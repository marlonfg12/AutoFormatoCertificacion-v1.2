import { chromium, BrowserContext, Page } from 'playwright';
import fs from 'fs';
import path from 'path';
import readline from 'readline';
import { loadEnv } from './storage';
import { stripHtmlAndImages } from './bugs-extractor';
import { TasksEvidenceCollector, CloseEvidenceBundle } from './tasks-evidence';

/**
 * FASE 2 — Monitor y Gestor de Tareas Diarias (Task y Task Adicionales)
 *
 * - Reutiliza .browser-session en modo HEADLESS (sin abrir pestaña); solo abre ventana si la sesión expiró.
 * - Identifica las tareas asignadas para la fecha objetivo (hoy por defecto en hora Colombia)
 *   y distribuye el tiempo estimado para que la suma diaria sea SIEMPRE exactamente 8h.
 * - Valida la hora actual (Colombia):
 *     • Antes de las 16:40 -> Modo APERTURA ("En progreso") con orden estricto:
 *         1) Activity = Testing
 *         2) Original Estimate = horas calculadas (suma total 8h)
 *         3) Remaining = Original Estimate
 *         4) State = En progreso (solo si está en "Por hacer"; si ya está en "En progreso", valida 1-3)
 *     • Desde las 16:40 en adelante -> Modo CIERRE ("Listo") con orden estricto:
 *         1) Activity = Testing
 *         2) Original Estimate = horas calculadas
 *         3) Remaining = 0 y Completed = Original Estimate
 *         4) State = Listo (SIEMPRE al final y SIEMPRE pidiendo confirmación manual en consola)
 * - Por seguridad, corre en modo SIMULACIÓN (DRY-RUN, sin modificar Azure) salvo que se pase --apply.
 */

const API_VERSION = '7.1';
const CONFIG_FILE = 'tasks-config.json';
const SESSION_DIR = path.resolve(process.cwd(), '.browser-session');
const BOGOTA_TIMEZONE = 'America/Bogota';
const MAX_WIT_BATCH = 80;
const MAX_CONCURRENT_COMMENTS = 5;

interface TasksConfig {
  orgUrl: string;
  defaultProject: string;
  queryAcrossProjects: boolean;
  workItemTypes: string[];
  tester: string;
  dailyHours: number;
  closeCutoff: string;      // "16:40"
  targetActivity: string;   // "Testing"
  todoState: string;        // "Por hacer"
  inProgressState: string;  // "En progreso"
  doneState: string;        // "Listo"
  maxDisplay: number;
}

interface CliOptions {
  testerQuery?: string;
  dateStr: string;          // YYYY-MM-DD (Colombia)
  timeOverride?: string;    // HH:MM para simular horario
  applyChanges: boolean;    // false = simulación (no modifica Azure)
  showAllStates: boolean;
  limit: number;
  config: TasksConfig;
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
  startDateIso: string;     // YYYY-MM-DD en Colombia o ''
  startDateDisplay: string; // DD/MM/YYYY o '—'
  changedDateDisplay: string;
  tags: string;
  parentId: string;
  url: string;
  commentsCount: number;
  lastComment: TaskComment | null;
}

export interface JsonPatchOp {
  op: 'add' | 'replace';
  path: string;
  value: string | number;
}

export interface PlannedFieldChange {
  step: number;
  fieldLabel: string;
  from: string;
  to: string;
  patchOp: JsonPatchOp;
}

export interface TaskActionPlan {
  task: TaskRecord;
  allocatedHours: number;
  skippedReason?: string;
  changes: PlannedFieldChange[];
}

function promptConfirm(question: string): Promise<boolean> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      const norm = ans.trim().toLowerCase();
      resolve(norm === 's' || norm === 'si' || norm === 'sí' || norm === 'y' || norm === 'yes');
    });
  });
}

function getTodayBogotaIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BOGOTA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date()); // YYYY-MM-DD
}

function getCurrentBogotaTimeHHMM(): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: BOGOTA_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date());
  const hh = parts.find((p) => p.type === 'hour')?.value || '00';
  const mm = parts.find((p) => p.type === 'minute')?.value || '00';
  return `${hh}:${mm}`;
}

function parseHHMMToMinutes(hhmm: string): number {
  const m = hhmm.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) throw new Error(`Formato de hora inválido (${hhmm}). Usa HH:MM (ej. 16:40).`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) {
    throw new Error(`Hora fuera de rango (${hhmm}).`);
  }
  return h * 60 + min;
}

function toBogotaDateIso(raw: string): string {
  if (!raw) return '';
  // Azure DevOps suele guardar StartDate como YYYY-MM-DDT05:00:00Z o YYYY-MM-DDT00:00:00Z
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BOGOTA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function formatDateDisplay(raw: string): string {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: BOGOTA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function loadTasksConfig(): TasksConfig {
  const defaults: TasksConfig = {
    orgUrl: 'https://dev.azure.com/interrapidisimo',
    defaultProject: 'PL - Portal Clientes',
    queryAcrossProjects: true,
    workItemTypes: ['Task Adicionales', 'Task'],
    tester: '',
    dailyHours: 8,
    closeCutoff: '16:40',
    targetActivity: 'Testing',
    todoState: 'Por hacer',
    inProgressState: 'En progreso',
    doneState: 'Listo',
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
      dailyHours: Number(parsed.dailyHours) > 0 ? Number(parsed.dailyHours) : defaults.dailyHours,
      closeCutoff: String(parsed.closeCutoff || defaults.closeCutoff).trim(),
      targetActivity: String(parsed.targetActivity || defaults.targetActivity).trim(),
      todoState: String(parsed.todoState || defaults.todoState).trim(),
      inProgressState: String(parsed.inProgressState || defaults.inProgressState).trim(),
      doneState: String(parsed.doneState || defaults.doneState).trim(),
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
  let dateStr = getTodayBogotaIso();
  let timeOverride: string | undefined;
  let applyChanges = false; // Fase 2: por defecto SIEMPRE simulación (dry-run)
  let showAllStates =
    process.env.npm_config_all === 'true' || process.env.npm_config_todos === 'true';
  let limit = config.maxDisplay;
  const positionalNameParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const lower = arg.toLowerCase().trim();
    if (lower === '--all' || lower === '--all-states' || lower === '--todos') {
      showAllStates = true;
    } else if (lower === '--apply' || lower === '--aplicar') {
      applyChanges = true;
    } else if (lower === '--dry-run' || lower === '--simular') {
      applyChanges = false;
    } else if ((lower === '--usuario' || lower === '--user' || lower === '-u') && args[i + 1]) {
      testerQuery = args[++i].trim();
    } else if ((lower === '--fecha' || lower === '--date' || lower === '-d') && args[i + 1]) {
      dateStr = args[++i].trim();
    } else if ((lower === '--hora' || lower === '--time' || lower === '-t') && args[i + 1]) {
      timeOverride = args[++i].trim();
    } else if ((lower === '--limit' || lower === '--top' || lower === '-n') && args[i + 1]) {
      const n = Number(args[++i]);
      if (n > 0) limit = n;
    } else if (/^\d{4}-\d{2}-\d{2}$/.test(arg)) {
      dateStr = arg;
    } else if (!arg.startsWith('-')) {
      positionalNameParts.push(arg.trim());
    }
  }

  if (positionalNameParts.length > 0) {
    testerQuery = positionalNameParts.join(' ').trim();
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Formato de fecha inválido (${dateStr}). Usa YYYY-MM-DD (ej. 2026-12-02).`);
  }

  return {
    testerQuery,
    dateStr,
    timeOverride,
    applyChanges,
    showAllStates,
    limit,
    config,
  };
}

function normalizeStr(s: string): string {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function isClosedState(state: string, doneState: string): boolean {
  const n = normalizeStr(state);
  return (
    n === normalizeStr(doneState) ||
    n === 'listo' ||
    n === 'done' ||
    n === 'closed' ||
    n === 'cerrado' ||
    n === 'removed' ||
    n === 'eliminado'
  );
}

function escapeWiqlString(val: string): string {
  return val.replace(/'/g, "''");
}

function formatHours(val: number | null): string {
  return val === null || val === undefined ? '—' : `${val}h`;
}

/**
 * Distribuye exactamente `totalHours` (8h) entre `count` tareas del día.
 * - Si divide exacto (ej. 2 -> [4,4], 4 -> [2,2,2,2], 1 -> [8], 8 -> [1..1]), todas reciben igual.
 * - Si no divide exacto (ej. 3 -> [3,3,2], 5 -> [2,2,2,1,1]), reparte enteros cuya suma es EXACTAMENTE 8h.
 * - Si hay más de 8 tareas, reparte decimales redondeados a 2 cifras ajustando el último para sumar exacto 8h.
 */
export function distributeDailyHours(totalHours: number, count: number): number[] {
  if (count <= 0) return [];
  if (count <= totalHours) {
    const base = Math.floor(totalHours / count);
    const rem = totalHours - base * count;
    return Array.from({ length: count }, (_, idx) => (idx < rem ? base + 1 : base));
  }
  const perTask = Math.floor((totalHours / count) * 100) / 100;
  const arr = Array.from({ length: count }, () => perTask);
  const currentSum = arr.reduce((a, b) => a + b, 0);
  arr[count - 1] = Number((arr[count - 1] + (totalHours - currentSum)).toFixed(2));
  return arr;
}

/**
 * Construye el plan de cambios por tarea respetando el orden estricto:
 *   - Antes de 16:40 (APERTURA):
 *       1. Activity = Testing
 *       2. Original Estimate = horas asignadas (suma diaria = 8h)
 *       3. Remaining = Original Estimate
 *       4. State = En progreso (solo si está en "Por hacer"; si ya está en "En progreso", solo valida 1-3)
 *   - Desde 16:40 (CIERRE):
 *       1. Activity = Testing
 *       2. Original Estimate = horas asignadas
 *       3. Remaining = 0 y Completed = Original Estimate
 *       4. State = Listo (SIEMPRE al final)
 */
export function buildActionPlans(
  todayTasks: TaskRecord[],
  mode: 'OPEN' | 'CLOSE',
  config: TasksConfig
): TaskActionPlan[] {
  const allocations = distributeDailyHours(config.dailyHours, todayTasks.length);
  const plans: TaskActionPlan[] = [];

  for (let i = 0; i < todayTasks.length; i++) {
    const task = todayTasks[i];
    const targetHours = allocations[i];
    const normState = normalizeStr(task.state);
    const changes: PlannedFieldChange[] = [];

    if (isClosedState(task.state, config.doneState)) {
      plans.push({
        task,
        allocatedHours: targetHours,
        skippedReason: `Ya se encuentra en estado "${task.state}" (sin cambios)`,
        changes: [],
      });
      continue;
    }

    // PASO 1: Activity = Testing
    if (normalizeStr(task.activity) !== normalizeStr(config.targetActivity)) {
      changes.push({
        step: 1,
        fieldLabel: 'Activity',
        from: task.activity || '—',
        to: config.targetActivity,
        patchOp: {
          op: task.activity && task.activity !== '—' ? 'replace' : 'add',
          path: '/fields/Microsoft.VSTS.Common.Activity',
          value: config.targetActivity,
        },
      });
    }

    // PASO 2: Original Estimate = targetHours (para sumar 8h entre todas las tareas del día)
    if (task.originalEstimate !== targetHours) {
      changes.push({
        step: 2,
        fieldLabel: 'Original Estimate',
        from: formatHours(task.originalEstimate),
        to: `${targetHours}h`,
        patchOp: {
          op: task.originalEstimate !== null ? 'replace' : 'add',
          path: '/fields/Microsoft.VSTS.Scheduling.OriginalEstimate',
          value: targetHours,
        },
      });
    }

    if (mode === 'OPEN') {
      // PASO 3 (APERTURA): Remaining = targetHours (Original Estimate)
      if (task.remainingWork !== targetHours) {
        changes.push({
          step: 3,
          fieldLabel: 'Remaining',
          from: formatHours(task.remainingWork),
          to: `${targetHours}h`,
          patchOp: {
            op: task.remainingWork !== null ? 'replace' : 'add',
            path: '/fields/Microsoft.VSTS.Scheduling.RemainingWork',
            value: targetHours,
          },
        });
      }

      // PASO 4 (APERTURA - SIEMPRE AL FINAL): State = En progreso solo si está en Por hacer
      if (normState === normalizeStr(config.todoState)) {
        changes.push({
          step: 4,
          fieldLabel: 'State',
          from: task.state,
          to: config.inProgressState,
          patchOp: {
            op: 'replace',
            path: '/fields/System.State',
            value: config.inProgressState,
          },
        });
      }
    } else {
      // PASO 3 (CIERRE >= 16:40): Remaining = 0 y Completed = targetHours
      if (task.remainingWork !== 0) {
        changes.push({
          step: 3,
          fieldLabel: 'Remaining',
          from: formatHours(task.remainingWork),
          to: '0h',
          patchOp: {
            op: task.remainingWork !== null ? 'replace' : 'add',
            path: '/fields/Microsoft.VSTS.Scheduling.RemainingWork',
            value: 0,
          },
        });
      }
      if (task.completedWork !== targetHours) {
        changes.push({
          step: 3,
          fieldLabel: 'Completed',
          from: formatHours(task.completedWork),
          to: `${targetHours}h`,
          patchOp: {
            op: task.completedWork !== null ? 'replace' : 'add',
            path: '/fields/Microsoft.VSTS.Scheduling.CompletedWork',
            value: targetHours,
          },
        });
      }

      // PASO 4 (CIERRE - SIEMPRE AL FINAL): State = Listo
      if (normState !== normalizeStr(config.doneState)) {
        changes.push({
          step: 4,
          fieldLabel: 'State',
          from: task.state,
          to: config.doneState,
          patchOp: {
            op: 'replace',
            path: '/fields/System.State',
            value: config.doneState,
          },
        });
      }
    }

    plans.push({
      task,
      allocatedHours: targetHours,
      changes,
    });
  }

  return plans;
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

  constructor(private orgUrl: string, private defaultProject: string) {}

  getContext(): BrowserContext {
    if (!this.context) throw new Error('Contexto de navegador no inicializado.');
    return this.context;
  }

  private get headers(): Record<string, string> {
    return {
      Accept: 'application/json',
      'X-TFS-FedAuthRedirect': 'Suppress',
      'X-Requested-With': 'XMLHttpRequest',
    };
  }

  /**
   * Conecta en modo HEADLESS (sin abrir pestaña). Si las cookies necesitan refresco silencioso,
   * navega de forma invisible antes de decidir si hace falta abrir el navegador para login.
   */
  async connect(): Promise<AuthenticatedUser> {
    if (!fs.existsSync(SESSION_DIR)) {
      fs.mkdirSync(SESSION_DIR, { recursive: true });
    }

    console.log('\x1b[36m[Sesión]\x1b[0m Conectando en segundo plano con sesión almacenada (.browser-session)...');
    this.context = await chromium.launchPersistentContext(SESSION_DIR, {
      headless: true,
    });

    // 1A. Intento directo por API con cookies almacenadas
    let silentUser = await this.tryGetConnectionUser();

    // 1B. Si falló, refresco silencioso dentro de una pestaña invisible (headless)
    if (!silentUser) {
      try {
        const hiddenPage = this.context.pages()[0] || (await this.context.newPage());
        await hiddenPage.goto(`${this.orgUrl}/${encodeURIComponent(this.defaultProject)}`, {
          waitUntil: 'domcontentloaded',
          timeout: 20000,
        });
        await hiddenPage.waitForTimeout(1500);
        const curUrl = hiddenPage.url();
        if (
          curUrl.includes('dev.azure.com') &&
          !curUrl.includes('login.microsoftonline.com') &&
          !curUrl.includes('signin')
        ) {
          silentUser = await this.tryGetConnectionUser();
        }
      } catch {
        // Se intentará login visual abajo
      }
    }

    if (silentUser) {
      console.log(
        `\x1b[32m[Sesión]\x1b[0m Conectado sin abrir navegador como: \x1b[1m${silentUser.displayName}\x1b[0m (${silentUser.uniqueName})`
      );
      return silentUser;
    }

    // 2. Fallback: abrir navegador visible para iniciar sesión
    console.log('\x1b[33m[Sesión]\x1b[0m La sesión almacenada expiró o requiere autenticación. Abriendo navegador...');
    await this.close();

    this.context = await chromium.launchPersistentContext(SESSION_DIR, {
      headless: false,
      viewport: { width: 1440, height: 900 },
      args: ['--start-maximized'],
    });
    this.context.setDefaultTimeout(35000);
    this.context.setDefaultNavigationTimeout(45000);

    const pages = this.context.pages();
    this.page = pages.length > 0 ? pages[0] : await this.context.newPage();

    await this.page.goto(`${this.orgUrl}/${encodeURIComponent(this.defaultProject)}`, {
      waitUntil: 'domcontentloaded',
    });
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

    console.log(
      `\x1b[32m[Sesión]\x1b[0m Autenticación completada como: \x1b[1m${userAfterLogin.displayName}\x1b[0m (${userAfterLogin.uniqueName})`
    );
    return userAfterLogin;
  }

  private async tryGetConnectionUser(): Promise<AuthenticatedUser | null> {
    if (!this.context) return null;
    try {
      const res = await this.context.request.get(`${this.orgUrl}/_apis/connectionData`, {
        headers: this.headers,
        failOnStatusCode: false,
        timeout: 20000,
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
      headers: { ...this.headers, 'Content-Type': 'application/json' },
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
    let lastErr: any;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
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
      } catch (err) {
        lastErr = err;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1200));
      }
    }
    throw lastErr;
  }

  /**
   * Aplica cambios reales en Azure DevOps mediante JSON Patch (solo cuando se ejecuta con --apply).
   * Siempre ejecuta las operaciones en orden estricto (State al final).
   */
  async patchWorkItem(project: string, workItemId: number, patchOps: JsonPatchOp[]): Promise<void> {
    if (!this.context) throw new Error('Contexto de navegador no inicializado.');
    const url = `${this.orgUrl}/${encodeURIComponent(project)}/_apis/wit/workitems/${workItemId}?api-version=${API_VERSION}`;
    const res = await this.context.request.patch(url, {
      headers: {
        ...this.headers,
        'Content-Type': 'application/json-patch+json',
      },
      data: patchOps,
      failOnStatusCode: false,
      timeout: 45000,
    });
    const ct = res.headers()['content-type'] || '';
    const text = await res.text();
    if (res.status() >= 400 || ct.includes('text/html')) {
      throw new Error(`HTTP ${res.status()} al actualizar Work Item ${workItemId}: ${text.substring(0, 300)}`);
    }
  }

  async queryTaskIds(opts: CliOptions, currentUser: AuthenticatedUser): Promise<number[]> {
    const typesList = opts.config.workItemTypes.map((t) => `'${escapeWiqlString(t)}'`).join(', ');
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

    const wiqlUrl = opts.config.queryAcrossProjects
      ? `${this.orgUrl}/_apis/wit/wiql?api-version=${API_VERSION}`
      : `${this.orgUrl}/${encodeURIComponent(opts.config.defaultProject)}/_apis/wit/wiql?api-version=${API_VERSION}`;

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
            date: formatDateDisplay(last.createdDate || last.modifiedDate || ''),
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

  const rawStart = String(f['Microsoft.VSTS.Scheduling.StartDate'] || '');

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
    startDateIso: toBogotaDateIso(rawStart),
    startDateDisplay: formatDateDisplay(rawStart),
    changedDateDisplay: formatDateDisplay(String(f['System.ChangedDate'] || '')),
    tags: String(f['System.Tags'] || '').trim(),
    parentId: parentId || '—',
    url: `${orgUrl}/${encodeURIComponent(project)}/_workitems/edit/${id}`,
    commentsCount: 0,
    lastComment: null,
  };
}

async function main() {
  console.log('\x1b[1m\x1b[36m==========================================================================\x1b[0m');
  console.log('\x1b[1m\x1b[36m   GESTOR DE TAREAS DIARIAS (FASE 5) - AZURE DEVOPS (HEADLESS-FIRST)      \x1b[0m');
  console.log('\x1b[1m\x1b[36m==========================================================================\x1b[0m\n');

  const config = loadTasksConfig();
  const opts = parseCliArgs(config);
  const client = new HeadlessFirstAdoClient(config.orgUrl, config.defaultProject);

  try {
    const currentUser = await client.connect();

    const effectiveTime = opts.timeOverride || getCurrentBogotaTimeHHMM();
    const currentMinutes = parseHHMMToMinutes(effectiveTime);
    const cutoffMinutes = parseHHMMToMinutes(config.closeCutoff);
    const mode: 'OPEN' | 'CLOSE' = currentMinutes < cutoffMinutes ? 'OPEN' : 'CLOSE';

    const targetLabel = opts.testerQuery || currentUser.displayName;
    console.log(`\x1b[36m[Usuario  ]\x1b[0m ${targetLabel}`);
    console.log(`\x1b[36m[Fecha CO ]\x1b[0m ${opts.dateStr} | Hora evaluada: \x1b[1m${effectiveTime}\x1b[0m (Corte cierre: ${config.closeCutoff})`);
    console.log(
      `\x1b[36m[Etapa    ]\x1b[0m ${
        mode === 'OPEN'
          ? `\x1b[33mAPERTURA (< ${config.closeCutoff}) -> Validar/pasar a "${config.inProgressState}"\x1b[0m`
          : `\x1b[35mCIERRE (>= ${config.closeCutoff}) -> Preparar cierre a "${config.doneState}" (con confirmación)\x1b[0m`
      }`
    );
    console.log(
      `\x1b[36m[Ejecución]\x1b[0m ${
        opts.applyChanges
          ? '\x1b[41m\x1b[37m MODO REAL (--apply): ESCRIBIRÁ EN AZURE DEVOPS \x1b[0m'
          : '\x1b[42m\x1b[30m SIMULACIÓN (DRY-RUN): NO MODIFICA NADA EN AZURE \x1b[0m'
      }\n`
    );

    // 1. Consultar todas las tareas de la query
    console.log('\x1b[34m[Query]\x1b[0m Consultando tareas asignadas...');
    const allIds = await client.queryTaskIds(opts, currentUser);
    const rawItems = await client.fetchWorkItems(allIds);
    const byId = new Map<number, TaskRecord>();
    for (const wi of rawItems) {
      const rec = mapWorkItemToTask(wi, config.orgUrl);
      byId.set(rec.id, rec);
    }
    const allTasks = allIds.map((id) => byId.get(id)).filter((t): t is TaskRecord => Boolean(t));

    // 2. Filtrar tareas del día evaluado (StartDate === dateStr)
    const todayTasks = allTasks.filter((t) => t.startDateIso === opts.dateStr);

    // Enriquecer Discussion solo de las tareas del día
    await runWithConcurrency(todayTasks, MAX_CONCURRENT_COMMENTS, async (task) => {
      if (!task.project) return;
      const disc = await client.fetchDiscussion(task.project, task.id);
      task.commentsCount = disc.count;
      task.lastComment = disc.last;
    });

    console.log(`\x1b[32m[Total Query]\x1b[0m ${allTasks.length} tareas totales | \x1b[1m${todayTasks.length} tarea(s) para el día ${opts.dateStr}\x1b[0m`);

    if (todayTasks.length === 0) {
      console.log(`\n\x1b[33mNo se encontraron tareas con Start Date = ${opts.dateStr}.\x1b[0m\n`);
      return;
    }

    // 3. Construir plan de cambios (distribución exacta de 8h + orden estricto 1..4)
    const plans = buildActionPlans(todayTasks, mode, config);
    const totalDistributed = plans.reduce((acc, p) => acc + p.allocatedHours, 0);
    const tasksWithChanges = plans.filter((p) => p.changes.length > 0);

    console.log(
      `\x1b[36m[Horas Día  ]\x1b[0m ${todayTasks.length} tarea(s) -> distribución: [${plans
        .map((p) => `${p.allocatedHours}h`)
        .join(' + ')}] = \x1b[1m${totalDistributed}h\x1b[0m (meta: ${config.dailyHours}h)\n`
    );

    console.log('\x1b[1m==========================================================================\x1b[0m');
    console.log(`\x1b[1m PLAN DE VALIDACIÓN Y CAMBIOS (${mode === 'OPEN' ? 'APERTURA < ' + config.closeCutoff : 'CIERRE >= ' + config.closeCutoff})\x1b[0m`);
    console.log('\x1b[1m==========================================================================\x1b[0m');

    for (const plan of plans) {
      const t = plan.task;
      console.log(`\n\x1b[1m[${t.id}]\x1b[0m (${t.workItemType}) — \x1b[1m${t.title}\x1b[0m`);
      console.log(`  • Actual    : State=${t.state} | Activity=${t.activity} | Orig=${formatHours(t.originalEstimate)} | Rem=${formatHours(t.remainingWork)} | Comp=${formatHours(t.completedWork)} | Discussion=${t.commentsCount}`);

      if (plan.skippedReason) {
        console.log(`  • Acción    : \x1b[90m${plan.skippedReason}\x1b[0m`);
      } else if (plan.changes.length === 0) {
        console.log(`  • Acción    : \x1b[32m✔ Ya cumple todos los criterios (sin cambios necesarios)\x1b[0m`);
      } else {
        console.log(`  • Cambios a aplicar (en orden estricto):`);
        for (const ch of plan.changes) {
          console.log(
            `      ${ch.step}. \x1b[33m${ch.fieldLabel}\x1b[0m: ${ch.from}  →  \x1b[32m\x1b[1m${ch.to}\x1b[0m  \x1b[90m(${ch.patchOp.op} ${ch.patchOp.path})\x1b[0m`
          );
        }
      }
    }

    console.log('\n\x1b[1m==========================================================================\x1b[0m');
    console.log(
      `  Resumen: ${tasksWithChanges.length} de ${plans.length} tarea(s) requieren cambios (${
        plans.length - tasksWithChanges.length
      } ya están al día).`
    );
    console.log('\x1b[1m==========================================================================\x1b[0m');

    // 4. En modo CIERRE (>= 16:40), recolectar Bugs reportados/abiertos + Pantallazos + Escenarios ejecutados hoy
    let closeBundle: CloseEvidenceBundle | null = null;
    if (mode === 'CLOSE') {
      console.log('\n\x1b[34m[Evidencias Cierre]\x1b[0m Consultando Bugs del usuario, escenarios ejecutados hoy y tomando pantallazos...');
      const collector = new TasksEvidenceCollector(
        client.getContext(),
        config.orgUrl,
        config.defaultProject,
        config.queryAcrossProjects
      );

      const useMe =
        !opts.testerQuery ||
        normalizeStr(opts.testerQuery) === normalizeStr(currentUser.displayName) ||
        normalizeStr(opts.testerQuery) === normalizeStr(currentUser.uniqueName);

      closeBundle = await collector.collectForClose({
        dateStr: opts.dateStr,
        testerName: opts.testerQuery || currentUser.displayName,
        testerEmail: useMe ? currentUser.uniqueName : '',
        testerId: useMe ? currentUser.id : '',
        useMeInWiql: useMe,
        captureScreenshots: true,
      });

      // 4A. Alerta exclusiva en consola para Bugs en estado "En Pruebas"
      if (closeBundle.bugsInTestingAlerts.length > 0) {
        console.log('\n\x1b[43m\x1b[30m ⚠ ALERTA: BUGS EN ESTADO "EN PRUEBAS" (PENDIENTES POR VALIDAR/CERRAR) \x1b[0m');
        for (const b of closeBundle.bugsInTestingAlerts) {
          console.log(
            `  \x1b[33m• Bug #${b.id}\x1b[0m (${b.state}) — ${b.title} | Start Date: ${b.startDateTimeDisplay}`
          );
          console.log(`    \x1b[90m${b.url}\x1b[0m`);
        }
      } else {
        console.log('\n\x1b[32m[Alerta En Pruebas]\x1b[0m No tienes bugs pendientes en estado "En Pruebas".');
      }

      // 4B. Resumen compacto en consola (sin saturar con el texto completo de cada comentario)
      const activeDayPlans = plans.filter((p) => !p.skippedReason);
      const bugsCreatedTodayCount = closeBundle.bugsForComments.filter((b) => b.isCreatedToday).length;
      const bugsClosedTodayPrevCount = closeBundle.bugsForComments.filter(
        (b) => !b.isCreatedToday && b.isClosedToday
      ).length;
      const bugsPendingPrevCount =
        closeBundle.bugsForComments.length - bugsCreatedTodayCount - bugsClosedTodayPrevCount;

      console.log('\n\x1b[1m==========================================================================\x1b[0m');
      console.log('\x1b[1m RESUMEN DE CIERRE DE JORNADA\x1b[0m');
      console.log('\x1b[1m==========================================================================\x1b[0m');
      console.log(`  • Escenarios ejecutados hoy   : \x1b[1m${closeBundle.dailyScenarios.length}\x1b[0m`);
      console.log(
        `  • Bugs incluidos              : \x1b[1m${closeBundle.bugsForComments.length}\x1b[0m (Creados hoy: ${bugsCreatedTodayCount} | Cerrados hoy de días previos: ${bugsClosedTodayPrevCount} | Abiertos previos: ${bugsPendingPrevCount})`
      );
      console.log(
        `  • Progress Reports (Plan+Cfg) : \x1b[1m${closeBundle.progressReports.length}\x1b[0m`
      );
      for (const pr of closeBundle.progressReports) {
        console.log(
          `      - ${pr.planName} | Config: ${pr.configurationName || 'Todas'}${
            pr.screenshotPath ? ` ✔ (${path.basename(pr.screenshotPath)})` : ' (sin captura)'
          }`
        );
      }
      console.log(
        `  • Comentarios por tarea       : \x1b[1m${closeBundle.comments.length}\x1b[0m (${closeBundle.bugsForComments.length} bug(s) + ${closeBundle.progressReports.length} progress report(s) + 1 resumen escenarios)`
      );
      console.log(
        `  • Tareas a comentar y cerrar  : \x1b[1m${activeDayPlans.length}\x1b[0m tarea(s) (los ${closeBundle.comments.length} comentarios irán en cada una)`
      );
      console.log('\x1b[1m==========================================================================\x1b[0m\n');
    }

    if (tasksWithChanges.length === 0) {
      console.log('\n\x1b[32m✔ No hay cambios pendientes por aplicar en Azure DevOps.\x1b[0m\n');
      return;
    }

    // 5. Modo simulación (sin tocar Azure)
    if (!opts.applyChanges) {
      if (mode === 'CLOSE') {
        const activeDayPlans = plans.filter((p) => !p.skippedReason);
        console.log('\x1b[1mTareas donde se agregarían los comentarios y pasos previos antes de confirmar "Listo":\x1b[0m');
        for (const p of activeDayPlans) {
          console.log(`  • [${p.task.id}] ${p.task.title}`);
          console.log(`    \x1b[36m${p.task.url}\x1b[0m`);
        }
        if (closeBundle?.tempScreenshotsDir) {
          console.log(
            `\n\x1b[90m  Pantallazos temporales generados en: ${closeBundle.tempScreenshotsDir} (se eliminarán automáticamente al confirmar cierre en --apply).\x1b[0m`
          );
        }
      }
      console.log(
        '\n\x1b[36m[Simulación]\x1b[0m Ningún cambio ni comentario fue enviado a Azure DevOps (modo dry-run activo).'
      );
      if (mode === 'CLOSE') {
        console.log(
          '\x1b[90m  En modo real (--apply) después de las ' +
            config.closeCutoff +
            ': primero guarda comentarios y horas (pasos 1-3), te muestra los enlaces para validar en Azure y luego te pide confirmación (s/N) para pasar a "Listo" y borrar los pantallazos temporales.\x1b[0m'
        );
      }
      console.log('');
      return;
    }

    // 6. Modo real (--apply)
    if (mode === 'OPEN') {
      // APERTURA (< 16:40): aplicar pasos 1 -> 4 en orden estricto (State siempre al final)
      for (const plan of tasksWithChanges) {
        const ops = plan.changes.map((c) => c.patchOp);
        await client.patchWorkItem(plan.task.project, plan.task.id, ops);
        console.log(`\x1b[32m✔ [${plan.task.id}]\x1b[0m Actualizada correctamente en Azure DevOps.`);
      }
      console.log('');
      return;
    }

    // CIERRE (>= 16:40) EN 2 ETAPAS:
    //   ETAPA 1: Guardar TODOS los comentarios en TODAS las tareas del día + aplicar campos previos (pasos 1-3, SIN cambiar State aún)
    //   ETAPA 2: Mostrar enlaces de las tareas para revisión manual y pedir confirmación (s/N) para pasar State -> Listo y eliminar pantallazos temporales
    const activeDayPlans = plans.filter((p) => !p.skippedReason);
    const collector = new TasksEvidenceCollector(
      client.getContext(),
      config.orgUrl,
      config.defaultProject,
      config.queryAcrossProjects
    );

    const uploadedImgByKey = new Map<string, string>();
    const tasksUpdatedInStage1: TaskActionPlan[] = [];

    console.log('\x1b[34m[Etapa 1/2 — Pre-cierre]\x1b[0m Publicando comentarios y guardando campos previos (sin cerrar estado aún)...\n');

    for (const plan of activeDayPlans) {
      // 1A. Publicar todos los comentarios en la tarea
      if (closeBundle && closeBundle.comments.length > 0) {
        for (const comment of closeBundle.comments) {
          let finalHtml = comment.htmlBody;
          if (comment.screenshotPath && fs.existsSync(comment.screenshotPath)) {
            const cacheKey = `${plan.task.project}::${comment.screenshotPath}`;
            let imgUrl = uploadedImgByKey.get(cacheKey);
            if (!imgUrl) {
              imgUrl = await collector.uploadScreenshot(plan.task.project, comment.screenshotPath);
              uploadedImgByKey.set(cacheKey, imgUrl);
            }
            finalHtml = finalHtml.replace('__IMG_URL__', imgUrl);
          }
          await collector.postComment(plan.task.project, plan.task.id, finalHtml);
        }
      }

      // 1B. Guardar pasos previos al cambio de estado (Activity, Original Estimate, Remaining=0, Completed=Original)
      const preStateOps = plan.changes.filter((c) => c.step < 4).map((c) => c.patchOp);
      if (preStateOps.length > 0) {
        await client.patchWorkItem(plan.task.project, plan.task.id, preStateOps);
      }

      tasksUpdatedInStage1.push(plan);
      console.log(
        `\x1b[32m✔ [${plan.task.id}]\x1b[0m ${closeBundle?.comments.length || 0} comentario(s) y campos previos guardados — \x1b[1m${plan.task.title}\x1b[0m`
      );
      console.log(`    \x1b[36m${plan.task.url}\x1b[0m`);
    }

    // ETAPA 2: Confirmación manual para cambiar State -> Listo y eliminar pantallazos temporales
    console.log(
      '\n\x1b[33m[Etapa 2/2 — Validación previa al cierre]\x1b[0m Puedes ingresar a los enlaces anteriores en Azure DevOps para revisar los comentarios adjuntos o agregar información adicional antes de cerrar.'
    );
    const confirmed = await promptConfirm(
      `¿Confirmas cambiar el estado de estas ${tasksUpdatedInStage1.length} tarea(s) a "${config.doneState}" y eliminar los pantallazos temporales? (s/N) > `
    );

    if (!confirmed) {
      console.log(
        `\n\x1b[33m[En espera]\x1b[0m Los comentarios y horas ya quedaron guardados en las tareas, pero su estado NO se cambió a "${config.doneState}".`
      );
      console.log(
        '\x1b[90m  Nota: Puedes cerrarlas manualmente en Azure DevOps cuando termines tu revisión.\x1b[0m\n'
      );
      return;
    }

    for (const plan of tasksUpdatedInStage1) {
      const stateOps = plan.changes.filter((c) => c.step === 4).map((c) => c.patchOp);
      if (stateOps.length > 0) {
        await client.patchWorkItem(plan.task.project, plan.task.id, stateOps);
      }
      console.log(`\x1b[32m✔ [${plan.task.id}]\x1b[0m Cerrada en estado "${config.doneState}".`);
    }

    if (closeBundle?.tempScreenshotsDir) {
      const deleted = TasksEvidenceCollector.cleanupTempScreenshots(closeBundle.tempScreenshotsDir);
      if (deleted) {
        console.log('\x1b[36m[Limpieza]\x1b[0m Pantallazos temporales eliminados correctamente.');
      }
    }
    console.log('');
  } catch (error: any) {
    console.error(`\n\x1b[31m[Error]\x1b[0m ${error.message || error}`);
  } finally {
    await client.close();
  }
}

main();
