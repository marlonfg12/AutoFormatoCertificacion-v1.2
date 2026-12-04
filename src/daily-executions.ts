import { Page } from 'playwright';
import fs from 'fs';
import path from 'path';
import { BrowserManager } from './browser';
import { loadEnv } from './storage';

/**
 * Monitor independiente de ejecuciones diarias de Test Cases en Azure DevOps.
 *
 * - Reutiliza la sesión guardada en .browser-session (sin PAT ni tokens).
 * - Consulta a nivel de PROYECTO completo todas las corridas (Test Runs) y sus
 *   resultados (Test Results) del día en hora local de Colombia (America/Bogota, UTC-5).
 * - Cuenta CADA ejecución realizada por el usuario en el día hacia la meta diaria
 *   (configurable desde testers.json), incluyendo si un mismo Test Case se ejecutó 2 o más veces.
 * - Modo equipo (--all): lee testers.json en la raíz del proyecto y muestra el resumen
 *   ejecutivo por cada integrante sin listar los escenarios individuales.
 */

const DEFAULT_PROJECT_URL = 'https://dev.azure.com/interrapidisimo/PL%20-%20Portal%20Clientes';
const DEFAULT_DAILY_GOAL = 10;
const API_VERSION = '7.1';
const BOGOTA_TIMEZONE = 'America/Bogota';
const MAX_CONCURRENT_RUN_FETCHES = 6;
const TESTERS_CONFIG_FILE = 'testers.json';

interface ProjectUrlInfo {
  orgUrl: string;          // https://dev.azure.com/{org}
  projectBaseUrl: string;  // https://dev.azure.com/{org}/{projectEncoded}
  orgName: string;
  projectName: string;
}

interface AuthenticatedUser {
  id: string;
  displayName: string;
  uniqueName: string;
}

interface CliOptions {
  projectUrl: string;
  dateStr: string;      // YYYY-MM-DD en hora de Colombia
  dailyGoal: number;
  dailyGoalSource: string;
  allUsers: boolean;
  userFilter?: string;
}

interface ExecutionRecord {
  runId: number;
  runName: string;
  resultId: number;
  testCaseId: string;
  testCaseTitle: string;
  outcome: string;
  state: string;
  executedAt: Date;
  durationMs?: number;
  executedByName: string;
  executedByEmail: string;
  executedById: string;
  planId?: string;
  suiteId?: string;
  suiteName?: string;
}

interface RawResponse {
  status: number;
  contentType: string;
  body: Buffer;
  continuationToken?: string;
}

interface BugCreatorRecord {
  id: number;
  createdByName: string;
  createdByEmail: string;
  createdById: string;
}

interface TeamConfig {
  dailyGoal?: number;
  testers: string[];
}

function loadTeamConfig(): TeamConfig {
  const configPath = path.resolve(process.cwd(), TESTERS_CONFIG_FILE);
  if (!fs.existsSync(configPath)) {
    return { testers: [] };
  }

  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);

    if (Array.isArray(parsed)) {
      const testers = parsed
        .map((item) => (typeof item === 'string' ? item.trim() : String(item?.name || item?.email || '').trim()))
        .filter(Boolean);
      return { testers };
    }

    if (parsed && typeof parsed === 'object') {
      const list = Array.isArray(parsed.testers) ? parsed.testers : [];
      const testers = list
        .map((item: any) => (typeof item === 'string' ? item.trim() : String(item?.name || item?.email || '').trim()))
        .filter(Boolean);
      const dailyGoal = Number(parsed.dailyGoal) > 0 ? Number(parsed.dailyGoal) : undefined;
      return { dailyGoal, testers };
    }
  } catch (err: any) {
    console.warn(`\x1b[33m[Aviso]\x1b[0m No se pudo leer ${TESTERS_CONFIG_FILE}: ${err.message}`);
  }

  return { testers: [] };
}

function parseValidDateMs(raw?: string): number | null {
  if (!raw) return null;
  const d = new Date(raw);
  const ms = d.getTime();
  if (!Number.isFinite(ms) || d.getUTCFullYear() <= 1970) {
    return null;
  }
  return ms;
}

function resolveIterationDurationMs(item: any): number | undefined {
  const iterations: any[] = Array.isArray(item?.iterationDetails) ? item.iterationDetails : [];
  if (iterations.length === 0) return undefined;

  let total = 0;
  let foundAny = false;

  for (const iter of iterations) {
    // 1. Fechas reales de la iteración del escenario (en ms, exactas con lo que muestra la UI de Azure)
    const iterStart = parseValidDateMs(iter?.startedDate);
    const iterEnd = parseValidDateMs(iter?.completedDate);
    if (iterStart !== null && iterEnd !== null && iterEnd >= iterStart) {
      total += iterEnd - iterStart;
      foundAny = true;
      continue;
    }

    // 2. Respaldo: en Azure DevOps API 7.1, iterationDetails[].durationInMs viene en ticks de 100ns (1ms = 10,000 ticks)
    if (typeof iter?.durationInMs === 'number' && Number.isFinite(iter.durationInMs) && iter.durationInMs >= 0) {
      total += Math.round(iter.durationInMs / 10000);
      foundAny = true;
    }
  }

  return foundAny ? total : undefined;
}

function resolveExecutionDurationMs(item: any, run: any, totalResultsInRun: number): number | undefined {
  // 1. Duración real de la iteración del escenario (evita incluir el tiempo previo del Run en corridas multi-escenario)
  const iterDuration = resolveIterationDurationMs(item);
  if (iterDuration !== undefined && iterDuration > 0) {
    return iterDuration;
  }

  // 2. Duración propia del resultado del escenario (TestCaseResult.durationInMs, en ms)
  if (typeof item?.durationInMs === 'number' && Number.isFinite(item.durationInMs) && item.durationInMs > 0) {
    return item.durationInMs;
  }

  // 3. Fechas propias del resultado del escenario (startedDate -> completedDate)
  const itemStart = parseValidDateMs(item?.startedDate);
  const itemEnd = parseValidDateMs(item?.completedDate);
  if (itemStart !== null && itemEnd !== null && itemEnd > itemStart) {
    return itemEnd - itemStart;
  }

  // 4. Respaldo con duración del Run SOLO si el Run contiene un único escenario.
  //    En runs con varios escenarios nunca se asigna el tiempo total del Run a cada escenario.
  if (totalResultsInRun === 1) {
    const runStart = parseValidDateMs(run?.startedDate);
    const runEnd = parseValidDateMs(run?.completedDate);
    if (runStart !== null && runEnd !== null && runEnd >= runStart) {
      return runEnd - runStart;
    }
  }

  // 5. Si el escenario registró explícitamente 0ms
  if (iterDuration === 0) {
    return 0;
  }
  if (itemStart !== null && itemEnd !== null && itemEnd === itemStart) {
    return 0;
  }
  if (typeof item?.durationInMs === 'number' && Number.isFinite(item.durationInMs) && item.durationInMs === 0) {
    return 0;
  }

  return undefined;
}

function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return 'N/A';
  }
  if (ms === 0) {
    return '0s';
  }
  if (ms < 1000) {
    return '< 1s';
  }

  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  if (hours > 0) {
    return `${hours}h ${String(minutes).padStart(2, '0')}m ${String(seconds).padStart(2, '0')}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
  }
  return `${seconds}s`;
}

function computeDurationStats(executions: ExecutionRecord[]): {
  minMs?: number;
  maxMs?: number;
  avgMs?: number;
} {
  const durations = executions
    .map((e) => e.durationMs)
    .filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d >= 0);

  if (durations.length === 0) {
    return {};
  }

  let minMs = durations[0];
  let maxMs = durations[0];
  let sumMs = 0;

  for (const d of durations) {
    if (d < minMs) minMs = d;
    if (d > maxMs) maxMs = d;
    sumMs += d;
  }

  return {
    minMs,
    maxMs,
    avgMs: sumMs / durations.length,
  };
}

function getTodayBogotaDateStr(): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: BOGOTA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(new Date()); // YYYY-MM-DD
}

function formatBogotaTime(date: Date): string {
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: BOGOTA_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

function getBogotaDateStr(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BOGOTA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function parseProjectUrl(rawUrl: string): ProjectUrlInfo {
  const u = new URL(rawUrl.trim());
  const segs = u.pathname.split('/').filter(Boolean);

  if (u.hostname.toLowerCase() === 'dev.azure.com') {
    if (segs.length < 2) {
      throw new Error(`La URL debe incluir organización y proyecto: ${rawUrl}`);
    }
    const orgSeg = segs[0];
    const projSeg = segs[1];
    return {
      orgUrl: `${u.origin}/${orgSeg}`,
      projectBaseUrl: `${u.origin}/${orgSeg}/${projSeg}`,
      orgName: decodeURIComponent(orgSeg),
      projectName: decodeURIComponent(projSeg),
    };
  }

  // Formato legacy {org}.visualstudio.com/{project}
  if (segs.length < 1) {
    throw new Error(`No se pudo identificar el proyecto en la URL: ${rawUrl}`);
  }
  const orgName = u.hostname.split('.')[0];
  const projSeg = segs[0];
  return {
    orgUrl: u.origin,
    projectBaseUrl: `${u.origin}/${projSeg}`,
    orgName,
    projectName: decodeURIComponent(projSeg),
  };
}

function resolveDailyGoal(teamConfig: TeamConfig, cliGoal?: number): { value: number; source: string } {
  if (cliGoal && cliGoal > 0) {
    return { value: cliGoal, source: 'parámetro --meta' };
  }
  if (teamConfig.dailyGoal && teamConfig.dailyGoal > 0) {
    return { value: teamConfig.dailyGoal, source: TESTERS_CONFIG_FILE };
  }
  return { value: DEFAULT_DAILY_GOAL, source: 'valor por defecto' };
}

function parseCliArgs(teamConfig: TeamConfig): CliOptions {
  loadEnv();

  const args = process.argv.slice(2);
  let projectUrl = (process.env.ADO_PROJECT_URL || DEFAULT_PROJECT_URL).trim();
  let dateStr = getTodayBogotaDateStr();
  let cliGoal: number | undefined;

  // Soporta también cuando el usuario ejecuta `npm run daily --all` sin el `--` previo
  let allUsers =
    process.env.npm_config_all === 'true' ||
    process.env.npm_config_todos === 'true' ||
    process.env.npm_config_equipo === 'true';

  let userFilter: string | undefined = process.env.ADO_USER_FILTER?.trim() || undefined;
  const positionalNameParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const lower = arg.toLowerCase().trim();
    if (lower === '--all' || lower === '--todos' || lower === '--equipo' || lower === 'all' || lower === 'todos' || lower === 'equipo') {
      allUsers = true;
    } else if ((arg === '--fecha' || arg === '--date' || arg === '-d') && args[i + 1]) {
      dateStr = args[++i].trim();
    } else if ((arg === '--meta' || arg === '--goal' || arg === '-g') && args[i + 1]) {
      const val = Number(args[++i]);
      if (val > 0) cliGoal = val;
    } else if ((arg === '--usuario' || arg === '--user' || arg === '-u') && args[i + 1]) {
      userFilter = args[++i].trim();
    } else if ((arg === '--proyecto' || arg === '--project' || arg === '-p') && args[i + 1]) {
      const p = args[++i].trim();
      projectUrl = p.startsWith('http')
        ? p
        : `https://dev.azure.com/interrapidisimo/${encodeURIComponent(p)}`;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) {
      dateStr = arg;
    } else if (arg.startsWith('http://') || arg.startsWith('https://')) {
      projectUrl = arg.trim();
    } else if (!arg.startsWith('-')) {
      positionalNameParts.push(arg.trim());
    }
  }

  if (positionalNameParts.length > 0 && !userFilter && !allUsers) {
    userFilter = positionalNameParts.join(' ').trim();
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Formato de fecha inválido (${dateStr}). Usa YYYY-MM-DD (ejemplo: 2026-11-12).`);
  }

  const resolvedGoal = resolveDailyGoal(teamConfig, cliGoal);

  return {
    projectUrl,
    dateStr,
    dailyGoal: resolvedGoal.value,
    dailyGoalSource: resolvedGoal.source,
    allUsers,
    userFilter,
  };
}

class DailyExecutionClient {
  constructor(private page: Page, private info: ProjectUrlInfo) {}

  async ensureAuthenticated(): Promise<void> {
    console.log(`\x1b[34m[Sesión]\x1b[0m Validando sesión en Azure DevOps: \x1b[36m${this.info.projectBaseUrl}\x1b[0m`);
    await this.page.goto(this.info.projectBaseUrl, { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(1500);

    if (
      this.page.url().includes('login.microsoftonline.com') ||
      this.page.url().includes('signin') ||
      this.page.url().includes('oauth')
    ) {
      console.log('\x1b[33m[Autenticación]\x1b[0m Por favor inicia sesión con tu cuenta corporativa en la ventana del navegador...');
      await this.page.waitForURL((u) => u.href.includes('dev.azure.com') && !u.href.includes('signin'), {
        timeout: 180000,
      });
      console.log('\x1b[32m[Autenticación]\x1b[0m Sesión iniciada con éxito.');
      await this.page.waitForLoadState('domcontentloaded');
      await this.page.waitForTimeout(1500);
    }
  }

  async getCurrentUser(): Promise<AuthenticatedUser | null> {
    try {
      const url = `${this.info.orgUrl}/_apis/connectionData`;
      const res = await this.rawGet(url, 'application/json');
      if (res.status >= 400 || res.contentType.includes('text/html')) return null;

      const data = JSON.parse(res.body.toString('utf8'));
      const authUser = data?.authenticatedUser;
      if (!authUser) return null;

      const id = String(authUser.id || '').trim();
      const displayName = String(
        authUser.providerDisplayName || authUser.customDisplayName || ''
      ).trim();
      const uniqueName = String(
        authUser.properties?.Account?.$value || authUser.uniqueName || ''
      ).trim();

      return { id, displayName, uniqueName };
    } catch {
      return null;
    }
  }

  async fetchRunsForDay(dateStr: string): Promise<any[]> {
    // Colombia es UTC-5 fijo (sin horario de verano)
    const dayStartBogota = new Date(`${dateStr}T00:00:00.000-05:00`);
    const dayEndBogota = new Date(`${dateStr}T23:59:59.999-05:00`);

    // Ampliamos ventana de consulta API en ±3 horas por seguridad con husos horarios
    const minUtc = new Date(dayStartBogota.getTime() - 3 * 3600 * 1000).toISOString();
    const maxUtc = new Date(dayEndBogota.getTime() + 3 * 3600 * 1000).toISOString();

    const runsById = new Map<number, any>();

    // 1. Consulta filtrada por ventana de fechas (QueryTestRuns, máx $top=100 por página)
    try {
      let continuationToken: string | undefined;
      do {
        const query: Record<string, string> = {
          minLastUpdatedDate: minUtc,
          maxLastUpdatedDate: maxUtc,
          '$top': '100',
          'api-version': API_VERSION,
        };
        if (continuationToken) {
          query.continuationToken = continuationToken;
        }
        const params = new URLSearchParams(query);
        const url = `${this.info.projectBaseUrl}/_apis/test/runs?${params.toString()}`;
        const res = await this.rawGet(url, 'application/json');

        if (res.status < 400 && !res.contentType.includes('text/html')) {
          const parsed = JSON.parse(res.body.toString('utf8'));
          const list: any[] = parsed?.value || [];
          for (const r of list) {
            if (r?.id) runsById.set(Number(r.id), r);
          }
          continuationToken = res.continuationToken;
        } else {
          break;
        }
      } while (continuationToken);
    } catch {
      // Si falla el filtro por fecha, se complementa con el listado general abajo
    }

    // 2. Respaldo/complemento: si no devolvió corridas, consultamos las corridas del proyecto
    if (runsById.size === 0) {
      try {
        const params = new URLSearchParams({
          '$top': '100',
          includeRunDetails: 'true',
          'api-version': API_VERSION,
        });
        const url = `${this.info.projectBaseUrl}/_apis/test/runs?${params.toString()}`;
        const res = await this.rawGet(url, 'application/json');
        if (res.status < 400 && !res.contentType.includes('text/html')) {
          const parsed = JSON.parse(res.body.toString('utf8'));
          const list: any[] = parsed?.value || [];
          for (const r of list) {
            const rawDate = r.lastUpdatedDate || r.completedDate || r.startedDate || r.createdDate;
            if (!rawDate) continue;
            const d = new Date(rawDate);
            if (
              d.getTime() >= dayStartBogota.getTime() - 12 * 3600 * 1000 &&
              d.getTime() <= dayEndBogota.getTime() + 12 * 3600 * 1000
            ) {
              runsById.set(Number(r.id), r);
            }
          }
        }
      } catch {
        // Ignorar error secundario
      }
    }

    return Array.from(runsById.values());
  }

  async fetchResultsForRun(run: any): Promise<ExecutionRecord[]> {
    const runId = Number(run.id);
    const buildUrl = (detailsToInclude: string) => {
      const params = new URLSearchParams({
        detailsToInclude,
        '$top': '100',
        'api-version': API_VERSION,
      });
      return `${this.info.projectBaseUrl}/_apis/test/Runs/${runId}/results?${params.toString()}`;
    };

    let res = await this.rawGet(buildUrl('Iterations'), 'application/json');
    if (res.status >= 400 || res.contentType.includes('text/html')) {
      res = await this.rawGet(buildUrl('None'), 'application/json');
    }

    if (res.status >= 400 || res.contentType.includes('text/html')) {
      return [];
    }

    const parsed = JSON.parse(res.body.toString('utf8'));
    const results: any[] = parsed?.value || [];
    const totalResultsInRun = results.length;
    const records: ExecutionRecord[] = [];

    for (const item of results) {
      const rawTimestamp =
        item.completedDate ||
        item.lastUpdatedDate ||
        item.startedDate ||
        run.completedDate ||
        run.lastUpdatedDate ||
        run.startedDate;

      const executedAt = rawTimestamp ? new Date(rawTimestamp) : new Date();

      const executedByObj = item.runBy || item.lastUpdatedBy || run.owner || {};
      const executedByName = String(executedByObj.displayName || '').trim();
      const executedByEmail = String(executedByObj.uniqueName || '').trim();
      const executedById = String(executedByObj.id || '').trim();

      const testCaseId = String(
        item.testCase?.id || item.testCaseReferenceId || 'S/N'
      ).trim();

      const testCaseTitle = String(
        item.testCaseTitle || item.testCase?.name || run.name || `Test Case ${testCaseId}`
      ).trim();

      const outcome = String(item.outcome || item.state || 'Executed').trim();
      const state = String(item.state || '').trim();
      const durationMs = resolveExecutionDurationMs(item, run, totalResultsInRun);

      records.push({
        runId,
        runName: String(run.name || `Run ${runId}`).trim(),
        resultId: Number(item.id || 0),
        testCaseId,
        testCaseTitle,
        outcome,
        state,
        executedAt,
        durationMs,
        executedByName,
        executedByEmail,
        executedById,
        planId: item.testPlan?.id ? String(item.testPlan.id) : (run.plan?.id ? String(run.plan.id) : undefined),
        suiteId: item.testSuite?.id ? String(item.testSuite.id) : undefined,
        suiteName: item.testSuite?.name ? String(item.testSuite.name) : undefined,
      });
    }

    return records;
  }

  /**
   * Consulta todos los Bugs creados en la fecha indicada (hora Colombia) a nivel de TODA la organización.
   * Solo se invoca en modo equipo (--all).
   */
  async fetchOrgBugsForDay(dateStr: string): Promise<BugCreatorRecord[]> {
    // Ventana de 1 día antes para cubrir diferencia UTC-5 en WIQL (que solo compara fechas por día)
    const dayStartBogota = new Date(`${dateStr}T00:00:00.000-05:00`);
    const prevDay = new Date(dayStartBogota.getTime() - 24 * 3600 * 1000);
    const minWiqlDate = getBogotaDateStr(prevDay);
    const nextDay = new Date(dayStartBogota.getTime() + 48 * 3600 * 1000);
    const maxWiqlDate = getBogotaDateStr(nextDay);

    const wiql = `
      SELECT [System.Id]
      FROM WorkItems
      WHERE [System.WorkItemType] = 'Bug'
        AND [System.CreatedDate] >= '${minWiqlDate}'
        AND [System.CreatedDate] <= '${maxWiqlDate}'
    `;

    try {
      const wiqlUrl = `${this.info.orgUrl}/_apis/wit/wiql?api-version=${API_VERSION}`;
      const wiqlRes = await this.rawPost(wiqlUrl, { query: wiql });
      if (wiqlRes.status >= 400 || wiqlRes.contentType.includes('text/html')) {
        return [];
      }

      const parsedWiql = JSON.parse(wiqlRes.body.toString('utf8'));
      const ids: number[] = (parsedWiql?.workItems || [])
        .map((w: any) => Number(w?.id))
        .filter((id: number) => Number.isFinite(id) && id > 0);

      if (ids.length === 0) return [];

      const out: BugCreatorRecord[] = [];
      const BATCH_SIZE = 100;

      for (let i = 0; i < ids.length; i += BATCH_SIZE) {
        const batch = ids.slice(i, i + BATCH_SIZE);
        const params = new URLSearchParams({
          ids: batch.join(','),
          fields: 'System.Id,System.CreatedBy,System.CreatedDate',
          errorPolicy: 'Omit',
          'api-version': API_VERSION,
        });
        const witUrl = `${this.info.orgUrl}/_apis/wit/workitems?${params.toString()}`;
        const witRes = await this.rawGet(witUrl, 'application/json');
        if (witRes.status >= 400 || witRes.contentType.includes('text/html')) continue;

        const witData = JSON.parse(witRes.body.toString('utf8'));
        for (const wi of witData?.value || []) {
          const f = wi?.fields || {};
          const rawCreated = String(f['System.CreatedDate'] || '');
          if (!rawCreated) continue;
          const createdDate = new Date(rawCreated);
          if (Number.isNaN(createdDate.getTime())) continue;
          if (getBogotaDateStr(createdDate) !== dateStr) continue;

          const createdBy = f['System.CreatedBy'] || {};
          const createdByName =
            typeof createdBy === 'string'
              ? createdBy.trim()
              : String(createdBy.displayName || '').trim();
          const createdByEmail =
            typeof createdBy === 'string' ? '' : String(createdBy.uniqueName || '').trim();
          const createdById =
            typeof createdBy === 'string' ? '' : String(createdBy.id || '').trim();

          out.push({
            id: Number(wi.id),
            createdByName,
            createdByEmail,
            createdById,
          });
        }
      }

      return out;
    } catch {
      return [];
    }
  }

  private async rawPost(url: string, body: any): Promise<RawResponse> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-TFS-FedAuthRedirect': 'Suppress',
      'X-Requested-With': 'XMLHttpRequest',
    };

    try {
      const res = await this.page.context().request.post(url, {
        headers,
        data: body,
        failOnStatusCode: false,
        timeout: 45000,
      });
      const resHeaders = res.headers();
      const contentType = resHeaders['content-type'] || '';
      const authProblem = [401, 403, 203].includes(res.status()) || contentType.includes('text/html');
      if (!authProblem) {
        return {
          status: res.status(),
          contentType,
          body: await res.body(),
          continuationToken: resHeaders['x-ms-continuationtoken'],
        };
      }
    } catch {
      // Fallback dentro de la página
    }

    const r = await this.page.evaluate(
      async ({ url, headers, payload }) => {
        const resp = await fetch(url, {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify(payload),
        });
        const buf = new Uint8Array(await resp.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, Array.from(buf.subarray(i, i + 0x8000)));
        }
        return {
          status: resp.status,
          contentType: resp.headers.get('content-type') || '',
          b64: btoa(bin),
        };
      },
      { url, headers, payload: body }
    );

    return {
      status: r.status,
      contentType: r.contentType,
      body: Buffer.from(r.b64, 'base64'),
    };
  }

  private async rawGet(url: string, accept: string): Promise<RawResponse> {
    const headers: Record<string, string> = {
      Accept: accept,
      'X-TFS-FedAuthRedirect': 'Suppress',
      'X-Requested-With': 'XMLHttpRequest',
    };

    try {
      const res = await this.page.context().request.get(url, {
        headers,
        failOnStatusCode: false,
        timeout: 45000,
      });
      const resHeaders = res.headers();
      const contentType = resHeaders['content-type'] || '';
      const authProblem = [401, 403, 203].includes(res.status()) || contentType.includes('text/html');
      if (!authProblem) {
        return {
          status: res.status(),
          contentType,
          body: await res.body(),
          continuationToken: resHeaders['x-ms-continuationtoken'],
        };
      }
    } catch {
      // Fallback a fetch dentro de la página
    }

    return this.inPageGet(url, headers);
  }

  private async inPageGet(url: string, headers: Record<string, string>): Promise<RawResponse> {
    const r = await this.page.evaluate(
      async ({ url, headers }) => {
        const resp = await fetch(url, { credentials: 'include', headers });
        const buf = new Uint8Array(await resp.arrayBuffer());
        let bin = '';
        for (let i = 0; i < buf.length; i += 0x8000) {
          bin += String.fromCharCode.apply(null, Array.from(buf.subarray(i, i + 0x8000)));
        }
        return {
          status: resp.status,
          contentType: resp.headers.get('content-type') || '',
          b64: btoa(bin),
          token: resp.headers.get('x-ms-continuationtoken') || '',
        };
      },
      { url, headers }
    );

    return {
      status: r.status,
      contentType: r.contentType,
      body: Buffer.from(r.b64, 'base64'),
      continuationToken: r.token || undefined,
    };
  }
}

function normalizeStr(s: string): string {
  return s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function matchesUser(
  rec: ExecutionRecord,
  currentUser: AuthenticatedUser | null,
  customFilter?: string
): boolean {
  if (customFilter) {
    const tokens = normalizeStr(customFilter).split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    const haystack = normalizeStr(
      `${rec.executedByName} ${rec.executedByEmail} ${rec.executedById}`
    );
    return tokens.every((token) => haystack.includes(token));
  }

  if (!currentUser) return true;

  if (currentUser.id && rec.executedById && currentUser.id.toLowerCase() === rec.executedById.toLowerCase()) {
    return true;
  }
  if (
    currentUser.uniqueName &&
    rec.executedByEmail &&
    normalizeStr(currentUser.uniqueName) === normalizeStr(rec.executedByEmail)
  ) {
    return true;
  }
  if (
    currentUser.displayName &&
    rec.executedByName &&
    normalizeStr(currentUser.displayName) === normalizeStr(rec.executedByName)
  ) {
    return true;
  }

  return false;
}

function matchesBugCreator(bug: BugCreatorRecord, testerQuery: string): boolean {
  const tokens = normalizeStr(testerQuery).split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return false;
  const haystack = normalizeStr(`${bug.createdByName} ${bug.createdByEmail} ${bug.createdById}`);
  return tokens.every((token) => haystack.includes(token));
}

function isPendingOutcome(outcome: string): boolean {
  return outcome.trim().toLowerCase() === 'pending';
}

function isSupersedableOutcome(outcome: string): boolean {
  const o = outcome.trim().toLowerCase();
  return o === 'paused' || o === 'inprogress' || o === 'blocked';
}

/**
 * Filtra ejecuciones transitorias/reemplazadas del mismo Test Case ID en el mismo día:
 * - "Pending": se descarta si el mismo TC tiene cualquier otra ejecución en otro estado ese día.
 * - "Paused", "InProgress" y "Blocked": se descartan si existe una ejecución posterior
 *   del mismo TC en otro estado (conservando solo la ejecución posterior).
 * - Si el TC solo existe en esos estados sin una ejecución posterior en otro estado, se conserva normal.
 */
function filterSupersededExecutions(executions: ExecutionRecord[]): ExecutionRecord[] {
  const sorted = [...executions].sort((a, b) => a.executedAt.getTime() - b.executedAt.getTime());

  const testCasesWithNonPending = new Set<string>();
  for (const exec of sorted) {
    if (exec.testCaseId && exec.testCaseId !== 'S/N' && !isPendingOutcome(exec.outcome)) {
      testCasesWithNonPending.add(exec.testCaseId);
    }
  }

  return sorted.filter((exec, idx) => {
    const tcId = exec.testCaseId;
    if (!tcId || tcId === 'S/N') return true;

    if (isPendingOutcome(exec.outcome) && testCasesWithNonPending.has(tcId)) {
      return false;
    }

    if (isSupersedableOutcome(exec.outcome)) {
      const currentNorm = exec.outcome.trim().toLowerCase();
      const hasLaterSupersedor = sorted.slice(idx + 1).some((later) => {
        if (later.testCaseId !== tcId) return false;
        const laterNorm = later.outcome.trim().toLowerCase();
        if (laterNorm === 'pending') return false;
        // Para Blocked: cualquier ejecución posterior (incluso otro Blocked) reemplaza la anterior,
        // evitando duplicados en estado Blocked y conservando solo la última ejecución.
        if (currentNorm === 'blocked') return true;
        // Para Paused / InProgress: se descarta si cambia posteriormente a otro estado.
        return laterNorm !== currentNorm;
      });
      if (hasLaterSupersedor) {
        return false;
      }
    }

    return true;
  });
}

function formatOutcomeBadge(outcome: string): string {
  const o = outcome.toLowerCase();
  if (o === 'passed') return '\x1b[32mPassed        \x1b[0m';
  if (o === 'failed') return '\x1b[31mFailed        \x1b[0m';
  if (o === 'blocked') return '\x1b[33mBlocked       \x1b[0m';
  if (o === 'notapplicable') return '\x1b[90mNotApplicable \x1b[0m';
  if (o === 'paused') return '\x1b[36mPaused        \x1b[0m';
  if (o === 'inprogress' || o === 'pending') return `\x1b[36m${outcome.padEnd(14, ' ')}\x1b[0m`;
  return outcome.padEnd(14, ' ');
}

function buildProgressBar(current: number, goal: number, width = 24): string {
  const ratio = Math.min(1, Math.max(0, current / goal));
  const filled = Math.round(ratio * width);
  const empty = width - filled;
  const color = current >= goal ? '\x1b[32m' : '\x1b[33m';
  return `${color}${'█'.repeat(filled)}\x1b[90m${'░'.repeat(empty)}\x1b[0m`;
}

function printUserSummaryBlock(
  executions: ExecutionRecord[],
  dailyGoal: number,
  bugsReportedCount?: number
): void {
  const totalExecutions = executions.length;
  const uniqueTestCases = new Set(executions.map((e) => e.testCaseId)).size;
  const repeatedExecutions = Math.max(0, totalExecutions - uniqueTestCases);

  const byOutcome = new Map<string, number>();
  for (const e of executions) {
    byOutcome.set(e.outcome, (byOutcome.get(e.outcome) || 0) + 1);
  }

  const breakdown =
    byOutcome.size > 0
      ? Array.from(byOutcome.entries())
          .map(([k, v]) => `${k}: ${v}`)
          .join(' | ')
      : 'Sin ejecuciones';

  const bar = buildProgressBar(totalExecutions, dailyGoal);
  const pct = Math.round((totalExecutions / dailyGoal) * 100);
  const durationStats = computeDurationStats(executions);

  console.log(
    `  • Total ejecuciones hoy (cuentan repetidas) : \x1b[1m${totalExecutions} / ${dailyGoal}\x1b[0m`
  );
  console.log(
    `  • Casos únicos vs. re-ejecuciones           : ${uniqueTestCases} únicos + ${repeatedExecutions} repetidas`
  );
  console.log(
    `  • Desglose por resultado                    : ${breakdown}`
  );
  if (bugsReportedCount !== undefined) {
    console.log(
      `  • Bugs reportados hoy                       : \x1b[1m${bugsReportedCount}\x1b[0m`
    );
  }
  console.log(
    `  • Menor tiempo de ejecución                 : ${formatDuration(durationStats.minMs)}`
  );
  console.log(
    `  • Mayor tiempo de ejecución                 : ${formatDuration(durationStats.maxMs)}`
  );
  console.log(
    `  • Promedio tiempo de ejecución              : ${formatDuration(durationStats.avgMs)}`
  );
  console.log(
    `  • Progreso                                  : [${bar}] ${pct}%`
  );
}

async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = idx++;
      if (current >= items.length) break;
      results[current] = await worker(items[current]);
    }
  });

  await Promise.all(runners);
  return results;
}

async function main() {
  console.log('\x1b[1m\x1b[36m==========================================================================\x1b[0m');
  console.log('\x1b[1m\x1b[36m   MONITOR DE EJECUCIONES DIARIAS DE TEST CASES - AZURE DEVOPS (API)      \x1b[0m');
  console.log('\x1b[1m\x1b[36m==========================================================================\x1b[0m\n');

  try {
    const teamConfig = loadTeamConfig();
    const opts = parseCliArgs(teamConfig);
    const projectInfo = parseProjectUrl(opts.projectUrl);

    const page = await BrowserManager.getPage();
    const client = new DailyExecutionClient(page, projectInfo);

    await client.ensureAuthenticated();

    const currentUser = await client.getCurrentUser();
    const userLabel = opts.allUsers
      ? teamConfig.testers.length > 0
        ? `EQUIPO CONFIGURADO EN ${TESTERS_CONFIG_FILE} (${teamConfig.testers.length} integrantes)`
        : 'TODOS LOS USUARIOS DEL PROYECTO'
      : opts.userFilter
      ? `Filtro: "${opts.userFilter}"`
      : currentUser
      ? `${currentUser.displayName} (${currentUser.uniqueName || currentUser.id})`
      : 'Usuario de la sesión actual';

    console.log(`\x1b[36m[Proyecto]\x1b[0m ${projectInfo.projectName} (${projectInfo.orgName})`);
    console.log(`\x1b[36m[Fecha CO]\x1b[0m ${opts.dateStr} (Zona horaria: ${BOGOTA_TIMEZONE})`);
    console.log(`\x1b[36m[Consulta]\x1b[0m ${userLabel}`);
    console.log(`\x1b[36m[Meta Día]\x1b[0m ${opts.dailyGoal} ejecuciones de Test Cases \x1b[90m(fuente: ${opts.dailyGoalSource})\x1b[0m\n`);

    console.log('\x1b[34m[API]\x1b[0m Consultando Test Runs del día en el proyecto...');
    const runs = await client.fetchRunsForDay(opts.dateStr);
    console.log(`\x1b[36m[Info]\x1b[0m Corridas (Test Runs) detectadas en la ventana del día: ${runs.length}`);

    const nestedResults = await runWithConcurrency(runs, MAX_CONCURRENT_RUN_FETCHES, (run) =>
      client.fetchResultsForRun(run)
    );

    const allResultsInWindow = nestedResults.flat();

    // Filtrar estrictamente por la fecha solicitada en hora de Colombia
    const allResultsForDay = allResultsInWindow.filter(
      (r) => getBogotaDateStr(r.executedAt) === opts.dateStr
    );

    // =========================================================================
    // MODO EQUIPO (--all): Reporte por cada tester de testers.json (sin tabla de escenarios)
    // =========================================================================
    if (opts.allUsers) {
      console.log('\x1b[34m[API]\x1b[0m Consultando Bugs reportados en el día a nivel de organización...');
      const allOrgBugsForDay = await client.fetchOrgBugsForDay(opts.dateStr);
      console.log(`\x1b[36m[Info]\x1b[0m Bugs reportados hoy en toda la organización: ${allOrgBugsForDay.length}`);

      let targetTesters: string[] = teamConfig.testers;

      // Si testers.json está vacío, tomamos todos los testers que ejecutaron en el día
      if (targetTesters.length === 0) {
        const detectedNames = new Set<string>();
        for (const r of allResultsForDay) {
          const name = r.executedByName || r.executedByEmail;
          if (name) detectedNames.add(name);
        }
        targetTesters = Array.from(detectedNames);
      }

      console.log('\n\x1b[1m==========================================================================\x1b[0m');
      console.log(`\x1b[1m REPORTE DIARIO DEL EQUIPO (${opts.dateStr})\x1b[0m`);
      console.log('\x1b[1m==========================================================================\x1b[0m');

      if (targetTesters.length === 0) {
        console.log('\n\x1b[33m  No hay integrantes en testers.json ni ejecuciones registradas en esta fecha.\x1b[0m\n');
        return;
      }

      let metGoalCount = 0;
      let totalTeamExecutions = 0;
      let totalTeamBugs = 0;

      for (const testerQuery of targetTesters) {
        const rawTesterExecs = allResultsForDay
          .filter((r) => matchesUser(r, null, testerQuery))
          .sort((a, b) => a.executedAt.getTime() - b.executedAt.getTime());

        const testerExecs = filterSupersededExecutions(rawTesterExecs);
        const testerBugsCount = allOrgBugsForDay.filter((b) =>
          matchesBugCreator(b, testerQuery)
        ).length;

        totalTeamExecutions += testerExecs.length;
        totalTeamBugs += testerBugsCount;
        const metGoal = testerExecs.length >= opts.dailyGoal;
        if (metGoal) metGoalCount++;

        const matchedAzureName =
          testerExecs.length > 0 && testerExecs[0].executedByName
            ? testerExecs[0].executedByName
            : testerQuery;

        const statusBadge = metGoal
          ? '\x1b[42m\x1b[30m META CUMPLIDA \x1b[0m'
          : `\x1b[43m\x1b[30m FALTAN ${opts.dailyGoal - testerExecs.length} \x1b[0m`;

        console.log(`\n\x1b[1m\x1b[36m▸ ${matchedAzureName}\x1b[0m  ${statusBadge}`);
        printUserSummaryBlock(testerExecs, opts.dailyGoal, testerBugsCount);
      }

      console.log('\n\x1b[1m==========================================================================\x1b[0m');
      console.log(
        `  \x1b[1mConsolidado Equipo:\x1b[0m ${metGoalCount} de ${targetTesters.length} integrantes cumplieron la meta (${totalTeamExecutions} ejecuciones totales | ${totalTeamBugs} bugs reportados)`
      );
      console.log('\x1b[1m==========================================================================\x1b[0m\n');
      return;
    }

    // =========================================================================
    // MODO INDIVIDUAL: Detalle de escenarios + resumen de meta diaria
    // =========================================================================
    const rawUserExecutions = allResultsForDay
      .filter((r) => matchesUser(r, currentUser, opts.userFilter))
      .sort((a, b) => a.executedAt.getTime() - b.executedAt.getTime());

    const userExecutions = filterSupersededExecutions(rawUserExecutions);

    if (opts.userFilter && userExecutions.length > 0) {
      const matchedIdentities = Array.from(
        new Set(
          userExecutions.map((e) =>
            e.executedByEmail ? `${e.executedByName} (${e.executedByEmail})` : e.executedByName
          )
        )
      );
      console.log(`\x1b[32m[Tester  ]\x1b[0m Coincidencia en Azure: \x1b[1m${matchedIdentities.join(', ')}\x1b[0m`);
    }

    console.log('\n\x1b[1m--------------------------------------------------------------------------\x1b[0m');
    console.log(`\x1b[1m DETALLE DE EJECUCIONES DEL DÍA (${opts.dateStr})\x1b[0m`);
    console.log('\x1b[1m--------------------------------------------------------------------------\x1b[0m');

    if (userExecutions.length === 0) {
      console.log('\n\x1b[33m  No se encontraron ejecuciones registradas para este usuario en la fecha indicada.\x1b[0m');
      if (allResultsForDay.length > 0) {
        const otherUsers = new Map<string, number>();
        for (const r of allResultsForDay) {
          const key = r.executedByName || r.executedByEmail || 'Sin nombre';
          otherUsers.set(key, (otherUsers.get(key) || 0) + 1);
        }
        console.log(`\x1b[90m  Nota: Se detectaron ${allResultsForDay.length} ejecuciones de otros miembros del equipo en esta fecha:\x1b[0m`);
        for (const [name, count] of otherUsers.entries()) {
          console.log(`\x1b[90m    - ${name}: ${count} ejecuciones\x1b[0m`);
        }
        console.log('\x1b[90m  (Puedes agregar los nombres a testers.json y ejecutar: npm run daily -- --all)\x1b[0m');
      }
    } else {
      const seenCountByTc = new Map<string, number>();

      console.log(
        `\x1b[90m${'#'.padEnd(4)} | ${'Hora CO'.padEnd(8)} | ${'Run ID'.padEnd(8)} | ${'TC ID'.padEnd(8)} | ${'Duración'.padEnd(11)} | ${'Estado'.padEnd(14)} | Caso de Prueba\x1b[0m`
      );
      console.log('\x1b[90m' + '-'.repeat(109) + '\x1b[0m');

      userExecutions.forEach((exec, idx) => {
        const num = String(idx + 1).padStart(2, '0').padEnd(4, ' ');
        const timeStr = formatBogotaTime(exec.executedAt).padEnd(8, ' ');
        const runStr = String(exec.runId).padEnd(8, ' ');
        const tcStr = String(exec.testCaseId).padEnd(8, ' ');
        const durationStr = formatDuration(exec.durationMs).padEnd(11, ' ');
        const outcomeBadge = formatOutcomeBadge(exec.outcome);

        const prevCount = seenCountByTc.get(exec.testCaseId) || 0;
        const currentCount = prevCount + 1;
        seenCountByTc.set(exec.testCaseId, currentCount);

        const repeatTag =
          currentCount > 1 ? ` \x1b[35m(repetida #${currentCount})\x1b[0m` : '';
        const titleShort =
          exec.testCaseTitle.length > 52
            ? exec.testCaseTitle.substring(0, 49) + '...'
            : exec.testCaseTitle;

        console.log(
          `${num} | ${timeStr} | ${runStr} | \x1b[36m${tcStr}\x1b[0m | ${durationStr} | ${outcomeBadge} | ${titleShort}${repeatTag}`
        );
      });
    }

    const totalExecutions = userExecutions.length;
    const remaining = Math.max(0, opts.dailyGoal - totalExecutions);

    console.log('\n\x1b[1m==========================================================================\x1b[0m');
    console.log('\x1b[1m RESUMEN DE META DIARIA\x1b[0m');
    console.log('\x1b[1m==========================================================================\x1b[0m');
    printUserSummaryBlock(userExecutions, opts.dailyGoal);

    if (totalExecutions >= opts.dailyGoal) {
      const extra = totalExecutions - opts.dailyGoal;
      console.log(
        `\n  \x1b[42m\x1b[30m META CUMPLIDA \x1b[0m \x1b[32m\x1b[1m¡Completaste las ${opts.dailyGoal} ejecuciones diarias!${
          extra > 0 ? ` (+${extra} adicionales)` : ''
        }\x1b[0m\n`
      );
    } else {
      console.log(
        `\n  \x1b[43m\x1b[30m EN PROGRESO \x1b[0m \x1b[33m\x1b[1mLlevas ${totalExecutions} de ${opts.dailyGoal} ejecuciones hoy. Te faltan ${remaining} para cumplir la meta.\x1b[0m\n`
      );
    }
  } catch (error: any) {
    console.error(`\n\x1b[31m[Error]\x1b[0m ${error.message || error}`);
  } finally {
    await BrowserManager.close();
  }
}

main();
