import { chromium, BrowserContext, Page } from 'playwright';
import fs from 'fs';
import path from 'path';
import { loadEnv } from './storage';
import { stripHtmlAndImages } from './bugs-extractor';

/**
 * FASE 1 (SOLO LECTURA) — Monitor de Tareas Asignadas (Task y Task Adicionales)
 *
 * - Reutiliza la sesión guardada en .browser-session en modo HEADLESS (sin abrir ventana).
 * - Solo si la sesión expiró o requiere login/MFA, abre el navegador visible para iniciar sesión.
 * - Ejecuta la query WIQL equivalente a:
 *     Assigned To = <tester / @Me>
 *     AND Work Item Type IN ('Task Adicionales', 'Task')
 *     (con soporte Query across projects)
 * - Extrae exclusivamente en modo lectura:
 *     State, Activity, Original Estimate, Remaining, Completed y Discussion.
 */

const API_VERSION = '7.1';
const CONFIG_FILE = 'tasks-config.json';
const SESSION_DIR = path.resolve(process.cwd(), '.browser-session');
const MAX_WIT_BATCH = 150;
const MAX_CONCURRENT_COMMENTS = 5;

interface TasksConfig {
  orgUrl: string;
  defaultProject: string;
  queryAcrossProjects: boolean;
  workItemTypes: string[];
  tester: string;
  maxDisplay: number;
}

interface CliOptions {
  testerQuery?: string;
  showAllStates: boolean;
  limit: number;
  orgUrl: string;
  defaultProject: string;
  queryAcrossProjects: boolean;
  workItemTypes: string[];
}

interface AuthenticatedUser {
  id: string;
  displayName: string;
  uniqueName: string;
}

interface TaskComment {
  author: string;
  date: string;
  text: string;
}

export interface TaskRecord {
  id: number;
  workItemType: string;
  title: string;
  project: string;
  assignedTo: string;
  state: string;
  activity: string;
  originalEstimate: number | null;
  remainingWork: number | null;
  completedWork: number | null;
  startDate: string;
  changedDate: string;
  tags: string;
  parentId: string;
  url: string;
  commentsCount: number;
  lastComment: TaskComment | null;
}

function loadTasksConfig(): TasksConfig {
  const defaults: TasksConfig = {
    orgUrl: 'https://dev.azure.com/interrapidisimo',
    defaultProject: 'PL - Portal Clientes',
    queryAcrossProjects: true,
    workItemTypes: ['Task Adicionales', 'Task'],
    tester: '',
    maxDisplay: 30,
  };

  const configPath = path.resolve(process.cwd(), CONFIG_FILE);
  if (!fs.existsSync(configPath)) return defaults;

  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return {
      orgUrl: String(parsed.orgUrl || defaults.orgUrl).replace(/\/+$/, ''),
      defaultProject: String(parsed.defaultProject || defaults.defaultProject).trim(),
      queryAcrossProjects:
        typeof parsed.queryAcrossProjects === 'boolean'
          ? parsed.queryAcrossProjects
          : defaults.queryAcrossProjects,
      workItemTypes:
        Array.isArray(parsed.workItemTypes) && parsed.workItemTypes.length > 0
          ? parsed.workItemTypes.map((t: any) => String(t).trim()).filter(Boolean)
          : defaults.workItemTypes,
      tester: String(parsed.tester || '').trim(),
      maxDisplay: Number(parsed.maxDisplay) > 0 ? Number(parsed.maxDisplay) : defaults.maxDisplay,
    };
  } catch (err: any) {
    console.warn(`\x1b[33m[Aviso]\x1b[0m No se pudo leer ${CONFIG_FILE}: ${err.message}`);
    return defaults;
  }
}

function parseCliArgs(config: TasksConfig): CliOptions {
  loadEnv();
  const args = process.argv.slice(2);

  let testerQuery: string | undefined = config.tester || undefined;
  let showAllStates =
    process.env.npm_config_all === 'true' || process.env.npm_config_todos === 'true';
  let limit = config.maxDisplay;
  const positionalNameParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const lower = arg.toLowerCase().trim();
    if (lower === '--all' || lower === '--all-states' || lower === '--todos') {
      showAllStates = true;
    } else if ((lower === '--usuario' || lower === '--user' || lower === '-u') && args[i + 1]) {
      testerQuery = args[++i].trim();
    } else if ((lower === '--limit' || lower === '--top' || lower === '-n') && args[i + 1]) {
      const n = Number(args[++i]);
      if (n > 0) limit = n;
    } else if (!arg.startsWith('-')) {
      positionalNameParts.push(arg.trim());
    }
  }

  if (positionalNameParts.length > 0) {
    testerQuery = positionalNameParts.join(' ').trim();
  }

  return {
    testerQuery,
    showAllStates,
    limit,
    orgUrl: config.orgUrl,
    defaultProject: config.defaultProject,
    queryAcrossProjects: config.queryAcrossProjects,
    workItemTypes: config.workItemTypes,
  };
}

function normalizeStr(s: string): string {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function isClosedState(state: string): boolean {
  const n = normalizeStr(state);
  return n === 'listo' || n === 'done' || n === 'closed' || n === 'cerrado' || n === 'removed' || n === 'eliminado';
}

function escapeWiqlString(val: string): string {
  return val.replace(/'/g, "''");
}

function formatDateShort(raw: string): string {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function formatHours(val: number | null): string {
  return val === null || val === undefined ? '—' : `${val}h`;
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

class HeadlessFirstAdoClient {
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private isHeadless = true;

  constructor(private orgUrl: string, private defaultProject: string) {}

  private get headers(): Record<string, string> {
    return {
      Accept: 'application/json',
      'X-TFS-FedAuthRedirect': 'Suppress',
      'X-Requested-With': 'XMLHttpRequest',
    };
  }

  /**
   * Conecta primero en modo HEADLESS (sin abrir ventana) reutilizando .browser-session.
   * Si la sesión no es válida (401/403/203/HTML), abre el navegador visible para login manual.
   */
  async connect(): Promise<AuthenticatedUser> {
    if (!fs.existsSync(SESSION_DIR)) {
      fs.mkdirSync(SESSION_DIR, { recursive: true });
    }

    // 1. Intento silencioso (headless, sin pestaña visible)
    console.log('\x1b[36m[Sesión]\x1b[0m Conectando en segundo plano con sesión almacenada (.browser-session)...');
    this.isHeadless = true;
    this.context = await chromium.launchPersistentContext(SESSION_DIR, {
      headless: true,
    });

    const silentUser = await this.tryGetConnectionUser();
    if (silentUser) {
      console.log(`\x1b[32m[Sesión]\x1b[0m Conectado sin abrir navegador como: \x1b[1m${silentUser.displayName}\x1b[0m (${silentUser.uniqueName})`);
      return silentUser;
    }

    // 2. Fallback: abrir navegador visible para que el usuario inicie sesión
    console.log('\x1b[33m[Sesión]\x1b[0m La sesión almacenada expiró o requiere autenticación. Abriendo navegador...');
    await this.close();

    this.isHeadless = false;
    this.context = await chromium.launchPersistentContext(SESSION_DIR, {
      headless: false,
      viewport: { width: 1440, height: 900 },
      args: ['--start-maximized'],
    });
    this.context.setDefaultTimeout(35000);
    this.context.setDefaultNavigationTimeout(45000);

    const pages = this.context.pages();
    this.page = pages.length > 0 ? pages[0] : await this.context.newPage();

    const loginTarget = `${this.orgUrl}/${encodeURIComponent(this.defaultProject)}`;
    await this.page.goto(loginTarget, { waitUntil: 'domcontentloaded' });
    await this.page.waitForTimeout(2000);

    if (
      this.page.url().includes('login.microsoftonline.com') ||
      this.page.url().includes('signin') ||
      this.page.url().includes('oauth')
    ) {
      console.log('\x1b[33m[Autenticación]\x1b[0m Por favor inicia sesión con tu cuenta corporativa en la ventana del navegador...');
      await this.page.waitForURL((u) => u.href.includes('dev.azure.com') && !u.href.includes('signin'), {
        timeout: 180000,
      });
      await this.page.waitForLoadState('domcontentloaded');
      await this.page.waitForTimeout(1500);
    }

    const userAfterLogin = await this.tryGetConnectionUser();
    if (!userAfterLogin) {
      throw new Error('No se pudo validar la sesión en Azure DevOps después del inicio de sesión.');
    }

    console.log(`\x1b[32m[Sesión]\x1b[0m Autenticación completada como: \x1b[1m${userAfterLogin.displayName}\x1b[0m (${userAfterLogin.uniqueName})`);
    return userAfterLogin;
  }

  private async tryGetConnectionUser(): Promise<AuthenticatedUser | null> {
    if (!this.context) return null;
    try {
      const url = `${this.orgUrl}/_apis/connectionData`;
      const res = await this.context.request.get(url, {
        headers: this.headers,
        failOnStatusCode: false,
        timeout: 25000,
      });
      const ct = res.headers()['content-type'] || '';
      if (res.status() !== 200 || ct.includes('text/html')) return null;

      const data = await res.json();
      const auth = data?.authenticatedUser;
      if (!auth) return null;

      return {
        id: String(auth.id || '').trim(),
        displayName: String(auth.providerDisplayName || auth.customDisplayName || '').trim(),
        uniqueName: String(auth.properties?.Account?.$value || auth.uniqueName || '').trim(),
      };
    } catch {
      return null;
    }
  }

  async postJson<T>(url: string, body: any): Promise<T> {
    if (!this.context) throw new Error('Contexto de navegador no inicializado.');
    const res = await this.context.request.post(url, {
      headers: {
        ...this.headers,
        'Content-Type': 'application/json',
      },
      data: body,
      failOnStatusCode: false,
      timeout: 45000,
    });
    const ct = res.headers()['content-type'] || '';
    const text = await res.text();
    if (res.status() >= 400 || ct.includes('text/html')) {
      throw new Error(`HTTP ${res.status()} en POST ${url}: ${text.substring(0, 250)}`);
    }
    return JSON.parse(text) as T;
  }

  async getJson<T>(url: string): Promise<T> {
    if (!this.context) throw new Error('Contexto de navegador no inicializado.');
    const res = await this.context.request.get(url, {
      headers: this.headers,
      failOnStatusCode: false,
      timeout: 45000,
    });
    const ct = res.headers()['content-type'] || '';
    const text = await res.text();
    if (res.status() >= 400 || ct.includes('text/html')) {
      throw new Error(`HTTP ${res.status()} en GET ${url}: ${text.substring(0, 250)}`);
    }
    return JSON.parse(text) as T;
  }

  async queryTaskIds(opts: CliOptions, currentUser: AuthenticatedUser): Promise<number[]> {
    const typesList = opts.workItemTypes.map((t) => `'${escapeWiqlString(t)}'`).join(', ');

    // Determinar filtro Assigned To:
    // - Si coincide con el usuario autenticado o no se especificó otro -> @Me (idéntico a la query del usuario)
    // - Si se pasó otro tester -> CONTAINS '<nombre>' para máxima compatibilidad
    const useMe =
      !opts.testerQuery ||
      normalizeStr(opts.testerQuery) === normalizeStr(currentUser.displayName) ||
      normalizeStr(opts.testerQuery) === normalizeStr(currentUser.uniqueName);

    const assignedClause = useMe
      ? `[System.AssignedTo] = @Me`
      : `[System.AssignedTo] CONTAINS '${escapeWiqlString(opts.testerQuery!)}'`;

    const wiql = `
      SELECT [System.Id]
      FROM WorkItems
      WHERE ${assignedClause}
        AND [System.WorkItemType] IN (${typesList})
      ORDER BY [Microsoft.VSTS.Scheduling.StartDate] DESC, [System.ChangedDate] DESC
    `;

    const wiqlUrl = opts.queryAcrossProjects
      ? `${this.orgUrl}/_apis/wit/wiql?api-version=${API_VERSION}`
      : `${this.orgUrl}/${encodeURIComponent(opts.defaultProject)}/_apis/wit/wiql?api-version=${API_VERSION}`;

    const data = await this.postJson<any>(wiqlUrl, { query: wiql });
    const items: any[] = data?.workItems || [];
    return items.map((w) => Number(w.id)).filter((id) => Number.isFinite(id) && id > 0);
  }

  async fetchWorkItems(ids: number[]): Promise<any[]> {
    if (ids.length === 0) return [];
    const all: any[] = [];
    for (let i = 0; i < ids.length; i += MAX_WIT_BATCH) {
      const batch = ids.slice(i, i + MAX_WIT_BATCH);
      const url = `${this.orgUrl}/_apis/wit/workitems?ids=${batch.join(',')}&$expand=Relations&errorPolicy=Omit&api-version=${API_VERSION}`;
      const data = await this.getJson<any>(url);
      for (const wi of data?.value || []) {
        if (wi?.id) all.push(wi);
      }
    }
    return all;
  }

  async fetchDiscussion(project: string, workItemId: number): Promise<{ count: number; last: TaskComment | null }> {
    const versions = ['7.1-preview.4', '7.1-preview.3'];
    for (const ver of versions) {
      try {
        const url = `${this.orgUrl}/${encodeURIComponent(project)}/_apis/wit/workItems/${workItemId}/comments?api-version=${ver}`;
        const data = await this.getJson<any>(url);
        const comments: any[] = data?.comments || data?.value || [];
        if (comments.length === 0) return { count: 0, last: null };

        comments.sort((a, b) => {
          const da = new Date(a.createdDate || a.modifiedDate || 0).getTime();
          const db = new Date(b.createdDate || b.modifiedDate || 0).getTime();
          return da - db;
        });

        const last = comments[comments.length - 1];
        return {
          count: comments.length,
          last: {
            author: String(last.createdBy?.displayName || last.modifiedBy?.displayName || 'Desconocido').trim(),
            date: formatDateShort(last.createdDate || last.modifiedDate || ''),
            text: stripHtmlAndImages(String(last.text || '')).replace(/\s+/g, ' ').trim(),
          },
        };
      } catch {
        // Probar siguiente versión
      }
    }
    return { count: 0, last: null };
  }

  async close(): Promise<void> {
    if (this.context) {
      await this.context.close();
      this.context = null;
      this.page = null;
    }
  }
}

function mapWorkItemToTask(wi: any, orgUrl: string): TaskRecord {
  const f = wi.fields || {};
  const id = Number(wi.id);
  const project = String(f['System.TeamProject'] || '').trim();
  const assignedObj = f['System.AssignedTo'];
  const assignedTo =
    typeof assignedObj === 'string'
      ? assignedObj
      : String(assignedObj?.displayName || '').trim();

  // Detectar HU Padre (Hierarchy-Reverse)
  let parentId = '';
  for (const rel of wi.relations || []) {
    if (rel.rel === 'System.LinkTypes.Hierarchy-Reverse') {
      const m = String(rel.url || '').match(/\/workItems\/(\d+)/i);
      if (m) {
        parentId = m[1];
        break;
      }
    }
  }

  const toNumOrNull = (v: any): number | null =>
    v !== undefined && v !== null && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : null;

  return {
    id,
    workItemType: String(f['System.WorkItemType'] || '').trim(),
    title: String(f['System.Title'] || '').trim(),
    project,
    assignedTo,
    state: String(f['System.State'] || '').trim(),
    activity: String(f['Microsoft.VSTS.Common.Activity'] || '').trim() || '—',
    originalEstimate: toNumOrNull(f['Microsoft.VSTS.Scheduling.OriginalEstimate']),
    remainingWork: toNumOrNull(f['Microsoft.VSTS.Scheduling.RemainingWork']),
    completedWork: toNumOrNull(f['Microsoft.VSTS.Scheduling.CompletedWork']),
    startDate: formatDateShort(String(f['Microsoft.VSTS.Scheduling.StartDate'] || '')),
    changedDate: formatDateShort(String(f['System.ChangedDate'] || '')),
    tags: String(f['System.Tags'] || '').trim(),
    parentId: parentId || '—',
    url: `${orgUrl}/${encodeURIComponent(project)}/_workitems/edit/${id}`,
    commentsCount: 0,
    lastComment: null,
  };
}

async function main() {
  console.log('\x1b[1m\x1b[36m==========================================================================\x1b[0m');
  console.log('\x1b[1m\x1b[36m   MONITOR DE TAREAS ASIGNADAS (FASE 1 - SOLO LECTURA) - AZURE DEVOPS     \x1b[0m');
  console.log('\x1b[1m\x1b[36m==========================================================================\x1b[0m\n');

  const config = loadTasksConfig();
  const opts = parseCliArgs(config);
  const client = new HeadlessFirstAdoClient(opts.orgUrl, opts.defaultProject);

  try {
    const currentUser = await client.connect();

    const targetLabel = opts.testerQuery || currentUser.displayName;
    console.log(`\x1b[36m[Usuario ]\x1b[0m ${targetLabel}`);
    console.log(`\x1b[36m[Tipos   ]\x1b[0m ${opts.workItemTypes.join(', ')}`);
    console.log(`\x1b[36m[Alcance ]\x1b[0m ${opts.queryAcrossProjects ? 'Todos los proyectos (Query across projects)' : opts.defaultProject}`);
    console.log(`\x1b[36m[Modo    ]\x1b[0m Solo lectura (sin modificaciones en Azure)\n`);

    console.log('\x1b[34m[Query]\x1b[0m Ejecutando consulta WIQL...');
    const allIds = await client.queryTaskIds(opts, currentUser);
    console.log(`\x1b[32m[Total]\x1b[0m Se encontraron \x1b[1m${allIds.length}\x1b[0m tareas asignadas en total.`);

    if (allIds.length === 0) {
      console.log('\n\x1b[33mNo se encontraron tareas para los criterios configurados.\x1b[0m\n');
      return;
    }

    // Traer campos de todas las tareas para tener el resumen exacto por estado
    const rawItems = await client.fetchWorkItems(allIds);
    const byId = new Map<number, TaskRecord>();
    for (const wi of rawItems) {
      const rec = mapWorkItemToTask(wi, opts.orgUrl);
      byId.set(rec.id, rec);
    }

    // Conservar el orden devuelto por la query (StartDate DESC, ChangedDate DESC)
    const allTasks = allIds.map((id) => byId.get(id)).filter((t): t is TaskRecord => Boolean(t));

    // Resumen global por estado y tipo
    const countByState = new Map<string, number>();
    const countByType = new Map<string, number>();
    for (const t of allTasks) {
      countByState.set(t.state || 'Sin estado', (countByState.get(t.state || 'Sin estado') || 0) + 1);
      countByType.set(t.workItemType, (countByType.get(t.workItemType) || 0) + 1);
    }

    console.log('\n\x1b[1m--- RESUMEN POR ESTADO (TOTAL QUERY) ---\x1b[0m');
    for (const [st, cnt] of countByState.entries()) {
      console.log(`  • ${st.padEnd(18, ' ')}: ${cnt}`);
    }
    console.log('\x1b[1m--- RESUMEN POR TIPO ---\x1b[0m');
    for (const [tp, cnt] of countByType.entries()) {
      console.log(`  • ${tp.padEnd(18, ' ')}: ${cnt}`);
    }

    // Filtrar para detalle: por defecto solo tareas NO cerradas (activas), o todas si --all
    const activeTasks = allTasks.filter((t) => !isClosedState(t.state));
    const toDisplay = (opts.showAllStates ? allTasks : activeTasks).slice(0, opts.limit);

    console.log(
      `\n\x1b[34m[Discussion]\x1b[0m Consultando comentarios de las ${toDisplay.length} tarea(s) ${
        opts.showAllStates ? 'más recientes' : 'activas (≠ Listo/Cerrado)'
      }...`
    );

    await runWithConcurrency(toDisplay, MAX_CONCURRENT_COMMENTS, async (task) => {
      if (!task.project) return;
      const disc = await client.fetchDiscussion(task.project, task.id);
      task.commentsCount = disc.count;
      task.lastComment = disc.last;
    });

    console.log('\n\x1b[1m==========================================================================\x1b[0m');
    console.log(
      `\x1b[1m DETALLE DE TAREAS (${opts.showAllStates ? `TODAS - mostrando ${toDisplay.length} de ${allTasks.length}` : `ACTIVAS ≠ Listo - ${activeTasks.length} encontradas`})\x1b[0m`
    );
    console.log('\x1b[1m==========================================================================\x1b[0m');

    if (toDisplay.length === 0) {
      console.log('\n\x1b[32m  No tienes tareas activas pendientes (todas están en Listo/Cerrado).\x1b[0m');
      console.log('\x1b[90m  Usa `npm run tasks -- --all` para ver las tareas ya cerradas más recientes.\x1b[0m\n');
    } else {
      for (const t of toDisplay) {
        const stateColor =
          normalizeStr(t.state).includes('progreso') || normalizeStr(t.state) === 'active'
            ? '\x1b[33m'
            : isClosedState(t.state)
            ? '\x1b[32m'
            : '\x1b[36m';

        console.log(`\n\x1b[1m[${t.id}]\x1b[0m (${t.workItemType}) — \x1b[1m${t.title}\x1b[0m`);
        console.log(`  • Proyecto          : ${t.project} | HU Padre: ${t.parentId} | Inicio: ${t.startDate}`);
        console.log(`  • State             : ${stateColor}${t.state}\x1b[0m`);
        console.log(`  • Activity          : ${t.activity}`);
        console.log(
          `  • Tiempos           : Original Estimate: \x1b[1m${formatHours(t.originalEstimate)}\x1b[0m | Remaining: \x1b[1m${formatHours(t.remainingWork)}\x1b[0m | Completed: \x1b[1m${formatHours(t.completedWork)}\x1b[0m`
        );
        if (t.lastComment) {
          const preview =
            t.lastComment.text.length > 140
              ? t.lastComment.text.substring(0, 137) + '...'
              : t.lastComment.text;
          console.log(
            `  • Discussion (${t.commentsCount})    : [${t.lastComment.date}] ${t.lastComment.author}: ${preview}`
          );
        } else {
          console.log(`  • Discussion (0)    : Sin comentarios`);
        }
      }
      console.log('');
    }
  } catch (error: any) {
    console.error(`\n\x1b[31m[Error]\x1b[0m ${error.message || error}`);
  } finally {
    await client.close();
  }
}

main();
