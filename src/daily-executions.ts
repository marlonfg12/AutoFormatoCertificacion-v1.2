import { Page } from 'playwright';
import { BrowserManager } from './browser';
import { loadEnv } from './storage';

/**
 * Monitor independiente de ejecuciones diarias de Test Cases en Azure DevOps.
 *
 * - Reutiliza la sesión guardada en .browser-session (sin PAT ni tokens).
 * - Consulta a nivel de PROYECTO completo todas las corridas (Test Runs) y sus
 *   resultados (Test Results) del día en hora local de Colombia (America/Bogota, UTC-5).
 * - Cuenta CADA ejecución realizada por el usuario en el día hacia la meta diaria
 *   (por defecto 14 TC diarios), incluyendo si un mismo Test Case se ejecutó 2 o más veces.
 */

const DEFAULT_PROJECT_URL = 'https://dev.azure.com/interrapidisimo/PL%20-%20Portal%20Clientes';
const DEFAULT_DAILY_GOAL = 14;
const API_VERSION = '7.1';
const BOGOTA_TIMEZONE = 'America/Bogota';
const MAX_CONCURRENT_RUN_FETCHES = 6;

interface ProjectUrlInfo {
  orgUrl: string;       // https://dev.azure.com/{org}
  projectBaseUrl: string; // https://dev.azure.com/{org}/{projectEncoded}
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

function parseCliArgs(): CliOptions {
  loadEnv();

  const args = process.argv.slice(2);
  let projectUrl = (process.env.ADO_PROJECT_URL || DEFAULT_PROJECT_URL).trim();
  let dateStr = getTodayBogotaDateStr();
  let dailyGoal = Number(process.env.DAILY_GOAL) > 0 ? Number(process.env.DAILY_GOAL) : DEFAULT_DAILY_GOAL;
  let allUsers = false;
  let userFilter: string | undefined = process.env.ADO_USER_FILTER?.trim() || undefined;

  const positionalNameParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--all' || arg === '--todos') {
      allUsers = true;
    } else if ((arg === '--fecha' || arg === '--date' || arg === '-d') && args[i + 1]) {
      dateStr = args[++i].trim();
    } else if ((arg === '--meta' || arg === '--goal' || arg === '-g') && args[i + 1]) {
      const val = Number(args[++i]);
      if (val > 0) dailyGoal = val;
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

  if (positionalNameParts.length > 0 && !userFilter) {
    userFilter = positionalNameParts.join(' ').trim();
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Formato de fecha inválido (${dateStr}). Usa YYYY-MM-DD (ejemplo: 2026-11-12).`);
  }

  return { projectUrl, dateStr, dailyGoal, allUsers, userFilter };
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

    // 1. Consulta filtrada por ventana de fechas (QueryTestRuns)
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

    // 2. Respaldo/complemento: si no devolvió corridas, consultamos las últimas corridas del proyecto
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
            if (d.getTime() >= dayStartBogota.getTime() - 12 * 3600 * 1000 &&
                d.getTime() <= dayEndBogota.getTime() + 12 * 3600 * 1000) {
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
    const params = new URLSearchParams({
      detailsToInclude: 'None',
      '$top': '100',
      'api-version': API_VERSION,
    });
    const url = `${this.info.projectBaseUrl}/_apis/test/Runs/${runId}/results?${params.toString()}`;
    const res = await this.rawGet(url, 'application/json');

    if (res.status >= 400 || res.contentType.includes('text/html')) {
      return [];
    }

    const parsed = JSON.parse(res.body.toString('utf8'));
    const results: any[] = parsed?.value || [];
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

      records.push({
        runId,
        runName: String(run.name || `Run ${runId}`).trim(),
        resultId: Number(item.id || 0),
        testCaseId,
        testCaseTitle,
        outcome,
        state,
        executedAt,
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
    const opts = parseCliArgs();
    const projectInfo = parseProjectUrl(opts.projectUrl);

    const page = await BrowserManager.getPage();
    const client = new DailyExecutionClient(page, projectInfo);

    await client.ensureAuthenticated();

    const currentUser = await client.getCurrentUser();
    const userLabel = opts.allUsers
      ? 'TODOS LOS USUARIOS DEL PROYECTO'
      : opts.userFilter
      ? `Filtro: "${opts.userFilter}"`
      : currentUser
      ? `${currentUser.displayName} (${currentUser.uniqueName || currentUser.id})`
      : 'Usuario de la sesión actual';

    console.log(`\x1b[36m[Proyecto]\x1b[0m ${projectInfo.projectName} (${projectInfo.orgName})`);
    console.log(`\x1b[36m[Fecha CO]\x1b[0m ${opts.dateStr} (Zona horaria: ${BOGOTA_TIMEZONE})`);
    console.log(`\x1b[36m[Usuario ]\x1b[0m ${userLabel}`);
    console.log(`\x1b[36m[Meta Día]\x1b[0m ${opts.dailyGoal} ejecuciones de Test Cases\n`);

    console.log('\x1b[34m[Consulta]\x1b[0m Consultando Test Runs del día en el proyecto...');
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

    // Filtrar por usuario (a menos que se pida --all)
    const userExecutions = opts.allUsers
      ? allResultsForDay
      : allResultsForDay.filter((r) => matchesUser(r, currentUser, opts.userFilter));

    // Ordenar cronológicamente por hora de ejecución
    userExecutions.sort((a, b) => a.executedAt.getTime() - b.executedAt.getTime());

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
      if (!opts.allUsers && allResultsForDay.length > 0) {
        const otherUsers = new Map<string, number>();
        for (const r of allResultsForDay) {
          const key = r.executedByName || r.executedByEmail || 'Sin nombre';
          otherUsers.set(key, (otherUsers.get(key) || 0) + 1);
        }
        console.log(`\x1b[90m  Nota: Se detectaron ${allResultsForDay.length} ejecuciones de otros miembros del equipo hoy:\x1b[0m`);
        for (const [name, count] of otherUsers.entries()) {
          console.log(`\x1b[90m    - ${name}: ${count} ejecuciones\x1b[0m`);
        }
        console.log('\x1b[90m  (Puedes ver todas con: npm run daily -- --all)\x1b[0m');
      }
    } else {
      const seenCountByTc = new Map<string, number>();

      console.log(
        `\x1b[90m${'#'.padEnd(4)} | ${'Hora CO'.padEnd(8)} | ${'Run ID'.padEnd(8)} | ${'TC ID'.padEnd(8)} | ${'Estado'.padEnd(14)} | Caso de Prueba\x1b[0m`
      );
      console.log('\x1b[90m' + '-'.repeat(95) + '\x1b[0m');

      userExecutions.forEach((exec, idx) => {
        const num = String(idx + 1).padStart(2, '0').padEnd(4, ' ');
        const timeStr = formatBogotaTime(exec.executedAt).padEnd(8, ' ');
        const runStr = String(exec.runId).padEnd(8, ' ');
        const tcStr = String(exec.testCaseId).padEnd(8, ' ');
        const outcomeBadge = formatOutcomeBadge(exec.outcome);

        const prevCount = seenCountByTc.get(exec.testCaseId) || 0;
        const currentCount = prevCount + 1;
        seenCountByTc.set(exec.testCaseId, currentCount);

        const repeatTag =
          currentCount > 1 ? ` \x1b[35m(repetida #${currentCount})\x1b[0m` : '';
        const ownerTag = opts.allUsers && exec.executedByName ? ` \x1b[90m[${exec.executedByName}]\x1b[0m` : '';
        const titleShort =
          exec.testCaseTitle.length > 52
            ? exec.testCaseTitle.substring(0, 49) + '...'
            : exec.testCaseTitle;

        console.log(
          `${num} | ${timeStr} | ${runStr} | \x1b[36m${tcStr}\x1b[0m | ${outcomeBadge} | ${titleShort}${repeatTag}${ownerTag}`
        );
      });
    }

    // Estadísticas y conteo hacia la meta de 14 TC diarios
    const totalExecutions = userExecutions.length;
    const uniqueTestCases = new Set(userExecutions.map((e) => e.testCaseId)).size;
    const repeatedExecutions = Math.max(0, totalExecutions - uniqueTestCases);

    const byOutcome = new Map<string, number>();
    for (const e of userExecutions) {
      byOutcome.set(e.outcome, (byOutcome.get(e.outcome) || 0) + 1);
    }

    const remaining = Math.max(0, opts.dailyGoal - totalExecutions);
    const bar = buildProgressBar(totalExecutions, opts.dailyGoal);

    console.log('\n\x1b[1m==========================================================================\x1b[0m');
    console.log('\x1b[1m RESUMEN DE META DIARIA\x1b[0m');
    console.log('\x1b[1m==========================================================================\x1b[0m');
    console.log(
      `  • Total ejecuciones hoy (cuentan repetidas) : \x1b[1m${totalExecutions}\x1b[0m / ${opts.dailyGoal}`
    );
    console.log(
      `  • Casos únicos vs. re-ejecuciones           : ${uniqueTestCases} únicos + ${repeatedExecutions} repetidas`
    );

    if (byOutcome.size > 0) {
      const breakdown = Array.from(byOutcome.entries())
        .map(([k, v]) => `${k}: ${v}`)
        .join(' | ');
      console.log(`  • Desglose por resultado                    : ${breakdown}`);
    }

    console.log(`  • Progreso                                  : [${bar}] ${Math.round((totalExecutions / opts.dailyGoal) * 100)}%`);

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
