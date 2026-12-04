import { BrowserContext, Page } from 'playwright';
import fs from 'fs';
import path from 'path';

const API_VERSION = '7.1';
const BOGOTA_TIMEZONE = 'America/Bogota';
const MAX_WIT_BATCH = 150;
const MAX_CONCURRENT = 5;

export interface BugEvidenceItem {
  id: number;
  project: string;
  title: string;
  state: string;
  createdBy: string;
  createdDateIso: string;       // YYYY-MM-DD (CO)
  startDateTimeDisplay: string; // DD/MM/YYYY HH:mm (CO)
  finishDateTimeDisplay: string; // DD/MM/YYYY HH:mm (CO) solo si Listo
  isListo: boolean;
  isEnPruebas: boolean;
  isCreatedToday: boolean;
  isClosedToday: boolean;
  url: string;
  screenshotPath?: string;
}

export interface DailyScenarioItem {
  testCaseId: string;
  title: string;
  outcome: string;
  timeCo: string;
  planId?: string;
  configurationName?: string;
}

export interface ProgressReportItem {
  planId: string;
  planName: string;
  configurationName: string;
  screenshotPath?: string;
}

export interface PlannedDiscussionComment {
  index: number;
  kind: 'bug' | 'progress-report' | 'scenarios';
  bugId?: number;
  screenshotPath?: string;
  previewText: string;
  htmlBody: string; // con placeholder __IMG_URL__ cuando se sube en --apply
}

export interface CloseEvidenceBundle {
  bugsForComments: BugEvidenceItem[];
  bugsInTestingAlerts: BugEvidenceItem[];
  dailyScenarios: DailyScenarioItem[];
  progressReports: ProgressReportItem[];
  comments: PlannedDiscussionComment[];
  tempScreenshotsDir?: string;
}

function normalizeStr(s: string): string {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function escapeWiql(s: string): string {
  return s.replace(/'/g, "''");
}

function escapeHtml(s: string): string {
  return (s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toBogotaDateIso(raw: string): string {
  if (!raw) return '';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '';
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: BOGOTA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(d);
}

function formatBogotaDateTime(raw: string): string {
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: BOGOTA_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

function formatBogotaTime(d: Date): string {
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: BOGOTA_TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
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

export class TasksEvidenceCollector {
  private headers: Record<string, string> = {
    Accept: 'application/json',
    'X-TFS-FedAuthRedirect': 'Suppress',
    'X-Requested-With': 'XMLHttpRequest',
  };

  constructor(
    private context: BrowserContext,
    private orgUrl: string,
    private defaultProject: string,
    private queryAcrossProjects: boolean
  ) {}

  /**
   * 1. Consulta todos los Bugs creados por el usuario:
   *    - Creados hoy (dateStr) en cualquier estado
   *    - Creados en cualquier fecha que NO estén en Listo/Cerrado
   * 2. Separa los que están en "En Pruebas" (solo alerta en consola).
   * 3. Captura pantallazo headless de cada Bug que irá a Discussion.
   * 4. Consulta los escenarios ejecutados hoy por el usuario (misma lógica que Daily Executions).
   * 5. Construye los comentarios: 1 por cada Bug + 1 comentario final con los escenarios ejecutados.
   */
  async collectForClose(params: {
    dateStr: string;
    testerName: string;
    testerEmail: string;
    testerId: string;
    useMeInWiql: boolean;
    captureScreenshots: boolean;
  }): Promise<CloseEvidenceBundle> {
    // A. Consultar Bugs del usuario
    const allBugs = await this.fetchUserBugs(params.dateStr, params.testerName, params.useMeInWiql);

    const bugsInTestingAlerts: BugEvidenceItem[] = [];
    const bugsForComments: BugEvidenceItem[] = [];

    for (const bug of allBugs) {
      if (bug.isEnPruebas) {
        // Los bugs en "En Pruebas" solo generan alerta en consola
        bugsInTestingAlerts.push(bug);
      } else if (bug.isCreatedToday || bug.isClosedToday || !bug.isListo) {
        // Creados hoy, cerrados a "Listo" hoy (Finish Date / Changed Date === hoy),
        // o abiertos de cualquier fecha (!Listo)
        bugsForComments.push(bug);
      }
    }

    // B. Consultar escenarios ejecutados en el día (misma lógica de Daily Executions)
    const dailyScenarios = await this.fetchDailyExecutedScenarios(
      params.dateStr,
      params.testerName,
      params.testerEmail,
      params.testerId
    );

    // C. Resolver combinaciones únicas de (Test Plan + Configuration) desde los escenarios ejecutados hoy
    const progressReports = await this.resolveProgressReportTargets(dailyScenarios);

    // D. Tomar pantallazos headless temporales (Bugs + Progress Reports)
    let tempScreenshotsDir: string | undefined;
    if (params.captureScreenshots && (bugsForComments.length > 0 || progressReports.length > 0)) {
      tempScreenshotsDir = path.resolve(process.cwd(), '.temp', 'tasks-screenshots', params.dateStr);
      if (!fs.existsSync(tempScreenshotsDir)) {
        fs.mkdirSync(tempScreenshotsDir, { recursive: true });
      }
      if (bugsForComments.length > 0) {
        await this.captureBugScreenshots(bugsForComments, tempScreenshotsDir);
      }
      if (progressReports.length > 0) {
        await this.captureProgressReports(progressReports, tempScreenshotsDir);
      }
    }

    // E. Construir la lista de comentarios:
    //    (1 por cada Bug + 1 por cada Progress Report + 1 comentario final de escenarios)
    const comments: PlannedDiscussionComment[] = [];
    let commentIdx = 1;

    for (const bug of bugsForComments) {
      const statusNote = bug.isListo
        ? `Estado: ${bug.state} | Fecha/Hora Solución (Finish Date): ${bug.finishDateTimeDisplay}`
        : `Estado: ${bug.state} (Aún no se soluciona)`;

      const previewLines = [
        `Bug #${bug.id} — ${bug.title}`,
        `Start Date (Creación): ${bug.startDateTimeDisplay}`,
        statusNote,
        bug.screenshotPath ? `Pantallazo: ${path.basename(bug.screenshotPath)}` : 'Pantallazo: No disponible',
      ];

      const htmlParts: string[] = [
        `<div><strong>Bug #${bug.id} — ${escapeHtml(bug.title)}</strong></div>`,
        `<div><strong>Start Date:</strong> ${escapeHtml(bug.startDateTimeDisplay)}</div>`,
        `<div><strong>Estado actual:</strong> ${escapeHtml(bug.state)}${
          bug.isListo
            ? ` &nbsp;|&nbsp; <strong>Finish Date (Solución):</strong> ${escapeHtml(bug.finishDateTimeDisplay)}`
            : ' — <em>Aún no se soluciona</em>'
        }</div>`,
      ];

      if (bug.screenshotPath) {
        htmlParts.push(`<div><br/><img src="__IMG_URL__" alt="Bug ${bug.id}" /></div>`);
      }

      comments.push({
        index: commentIdx++,
        kind: 'bug',
        bugId: bug.id,
        screenshotPath: bug.screenshotPath,
        previewText: previewLines.join('\n'),
        htmlBody: htmlParts.join('\n'),
      });
    }

    // Comentario(s) de Progress Report (solo Test Plan + Configuration)
    for (const pr of progressReports) {
      const cfgLabel = pr.configurationName || 'Todas';
      const previewLines = [
        `Progress Report — Test Plan: ${pr.planName} (ID: ${pr.planId})`,
        `Configuración: ${cfgLabel}`,
        pr.screenshotPath ? `Pantallazo: ${path.basename(pr.screenshotPath)}` : 'Pantallazo: No disponible',
      ];
      const htmlParts: string[] = [
        `<div><strong>Progress Report — ${escapeHtml(pr.planName)}</strong></div>`,
        `<div><strong>Configuración:</strong> ${escapeHtml(cfgLabel)} &nbsp;|&nbsp; <strong>Fecha:</strong> ${escapeHtml(params.dateStr)}</div>`,
      ];
      if (pr.screenshotPath) {
        htmlParts.push(`<div><br/><img src="__IMG_URL__" alt="Progress Report ${escapeHtml(pr.planName)}" /></div>`);
      }

      comments.push({
        index: commentIdx++,
        kind: 'progress-report',
        screenshotPath: pr.screenshotPath,
        previewText: previewLines.join('\n'),
        htmlBody: htmlParts.join('\n'),
      });
    }

    // Último comentario: escenarios ejecutados del día
    if (dailyScenarios.length > 0) {
      const byOutcome = new Map<string, number>();
      for (const sc of dailyScenarios) {
        byOutcome.set(sc.outcome, (byOutcome.get(sc.outcome) || 0) + 1);
      }
      const outcomeSummary = Array.from(byOutcome.entries())
        .map(([k, v]) => `${k}: ${v}`)
        .join(' | ');

      const previewLines = [
        `Se realiza la ejecución de ${dailyScenarios.length} escenario(s) el día ${params.dateStr} (${outcomeSummary}):`,
        ...dailyScenarios.map((sc, i) => `  ${i + 1}. [TC ${sc.testCaseId}] ${sc.title} — ${sc.outcome} (${sc.timeCo})`),
      ];

      const htmlList = dailyScenarios
        .map(
          (sc) =>
            `<li><strong>TC ${escapeHtml(sc.testCaseId)}</strong> — ${escapeHtml(sc.title)} (<strong>${escapeHtml(
              sc.outcome
            )}</strong> - ${escapeHtml(sc.timeCo)})</li>`
        )
        .join('');

      const htmlBody = [
        `<div><strong>Ejecución de escenarios del día (${escapeHtml(params.dateStr)})</strong></div>`,
        `<div>Se realiza la ejecución de ${dailyScenarios.length} escenario(s) correspondientes a la jornada (${escapeHtml(
          outcomeSummary
        )}):</div>`,
        `<ul>${htmlList}</ul>`,
      ].join('\n');

      comments.push({
        index: commentIdx++,
        kind: 'scenarios',
        previewText: previewLines.join('\n'),
        htmlBody,
      });
    } else {
      comments.push({
        index: commentIdx++,
        kind: 'scenarios',
        previewText: `Sin escenarios ejecutados registrados en Azure Test Plans para el día ${params.dateStr}.`,
        htmlBody: `<div>Se realiza seguimiento de jornada (${escapeHtml(
          params.dateStr
        )}). No se registraron ejecuciones de escenarios en Azure Test Plans en esta fecha.</div>`,
      });
    }

    return {
      bugsForComments,
      bugsInTestingAlerts,
      dailyScenarios,
      progressReports,
      comments,
      tempScreenshotsDir,
    };
  }

  static cleanupTempScreenshots(dir?: string): boolean {
    if (!dir || !fs.existsSync(dir)) return false;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }

  private async fetchUserBugs(
    dateStr: string,
    testerName: string,
    useMeInWiql: boolean
  ): Promise<BugEvidenceItem[]> {
    const createdByClause = useMeInWiql
      ? `[System.CreatedBy] = @Me`
      : `[System.CreatedBy] CONTAINS '${escapeWiql(testerName)}'`;

    // Trae: (1) Bugs creados por mí desde hace 1 día (para cubrir huso horario CO de hoy)
    //    O  (2) Bugs cuyo cambio de estado (StateChangeDate) fue hoy (>= minWiqlDate)
    //    O  (3) Bugs creados por mí en cualquier fecha cuyo estado no sea Listo/Closed/Removed
    const prevDate = new Date(`${dateStr}T00:00:00.000-05:00`);
    prevDate.setDate(prevDate.getDate() - 1);
    const minWiqlDate = toBogotaDateIso(prevDate.toISOString());

    const wiql = `
      SELECT [System.Id]
      FROM WorkItems
      WHERE [System.WorkItemType] = 'Bug'
        AND ${createdByClause}
        AND (
          [System.CreatedDate] >= '${minWiqlDate}'
          OR [Microsoft.VSTS.Common.StateChangeDate] >= '${minWiqlDate}'
          OR [System.State] NOT IN ('Listo', 'Done', 'Closed', 'Cerrado', 'Removed', 'Eliminado')
        )
      ORDER BY [System.CreatedDate] DESC
    `;

    const wiqlUrl = this.queryAcrossProjects
      ? `${this.orgUrl}/_apis/wit/wiql?api-version=${API_VERSION}`
      : `${this.orgUrl}/${encodeURIComponent(this.defaultProject)}/_apis/wit/wiql?api-version=${API_VERSION}`;

    const wiqlRes = await this.postJson<any>(wiqlUrl, { query: wiql });
    const ids: number[] = (wiqlRes?.workItems || [])
      .map((w: any) => Number(w.id))
      .filter((id: number) => Number.isFinite(id) && id > 0);

    if (ids.length === 0) return [];

    const rawItems: any[] = [];
    for (let i = 0; i < ids.length; i += MAX_WIT_BATCH) {
      const batch = ids.slice(i, i + MAX_WIT_BATCH);
      const url = `${this.orgUrl}/_apis/wit/workitems?ids=${batch.join(',')}&errorPolicy=Omit&api-version=${API_VERSION}`;
      const data = await this.getJson<any>(url);
      for (const wi of data?.value || []) {
        if (wi?.id) rawItems.push(wi);
      }
    }

    const out: BugEvidenceItem[] = [];
    for (const wi of rawItems) {
      const f = wi.fields || {};
      const id = Number(wi.id);
      const project = String(f['System.TeamProject'] || this.defaultProject).trim();
      const title = String(f['System.Title'] || `Bug ${id}`).trim();
      const state = String(f['System.State'] || '').trim();
      const normState = normalizeStr(state);

      const createdRaw = String(f['System.CreatedDate'] || '');
      const startRaw = String(f['Microsoft.VSTS.Scheduling.StartDate'] || createdRaw);
      const stateChangeRaw = String(f['Microsoft.VSTS.Common.StateChangeDate'] || '');
      const finishRaw = String(f['Microsoft.VSTS.Scheduling.FinishDate'] || stateChangeRaw || '');

      const createdDateIso = toBogotaDateIso(createdRaw);
      const stateChangeDateIso = toBogotaDateIso(stateChangeRaw);

      const isCreatedToday = createdDateIso === dateStr;
      const isListo =
        normState === 'listo' || normState === 'done' || normState === 'closed' || normState === 'cerrado';
      // Para bugs en Listo de días previos, se valida exactamente por StateChangeDate === hoy
      // (fecha real en que cambió su estado a Listo, sin llamadas extra de historial y sin falsos positivos por edición de comentarios)
      const isClosedToday = isListo && stateChangeDateIso === dateStr;
      const isRemoved = normState === 'removed' || normState === 'eliminado';
      const isEnPruebas = normState === 'en pruebas' || normState === 'pruebas';

      if (isRemoved) continue;
      if (isListo && !isCreatedToday && !isClosedToday) continue;

      const createdByObj = f['System.CreatedBy'];
      const createdBy =
        typeof createdByObj === 'string'
          ? createdByObj
          : String(createdByObj?.displayName || '').trim();

      out.push({
        id,
        project,
        title,
        state,
        createdBy,
        createdDateIso,
        startDateTimeDisplay: formatBogotaDateTime(startRaw),
        finishDateTimeDisplay: isListo ? formatBogotaDateTime(finishRaw) : '',
        isListo,
        isEnPruebas,
        isCreatedToday,
        isClosedToday,
        url: `${this.orgUrl}/${encodeURIComponent(project)}/_workitems/edit/${id}`,
      });
    }

    out.sort((a, b) => a.id - b.id);
    return out;
  }

  /**
   * Captura pantallazo limpio (1440x900) de la vista del Bug en Azure DevOps en modo headless.
   */
  private async captureBugScreenshots(bugs: BugEvidenceItem[], outDir: string): Promise<void> {
    let page: Page | null = null;
    try {
      page = await this.context.newPage();
      await page.setViewportSize({ width: 1440, height: 900 });

      for (const bug of bugs) {
        try {
          await page.goto(bug.url, { waitUntil: 'domcontentloaded', timeout: 35000 });
          // Esperar a que cargue el formulario del Work Item
          await page
            .waitForSelector('.work-item-form-main, .work-item-title-textfield, [aria-label="Title Field"]', {
              timeout: 15000,
            })
            .catch(() => {});
          await page.waitForTimeout(1800);

          const filePath = path.join(outDir, `bug_${bug.id}.png`);
          await page.screenshot({ path: filePath, fullPage: false });
          bug.screenshotPath = filePath;
        } catch (err: any) {
          console.warn(`\x1b[33m[Aviso Pantallazo]\x1b[0m No se pudo capturar pantallazo de Bug #${bug.id}: ${err.message}`);
        }
      }
    } finally {
      if (page) {
        await page.close().catch(() => {});
      }
    }
  }

  /**
   * Resuelve los pares únicos (Test Plan + Configuration) a partir de los escenarios ejecutados hoy.
   */
  private async resolveProgressReportTargets(
    dailyScenarios: DailyScenarioItem[]
  ): Promise<ProgressReportItem[]> {
    const projectBaseUrl = `${this.orgUrl}/${encodeURIComponent(this.defaultProject)}`;
    const uniquePairs = new Map<string, { planId: string; configurationName: string }>();

    for (const sc of dailyScenarios) {
      if (!sc.planId) continue;
      const cfg = (sc.configurationName || '').trim();
      const key = `${sc.planId}::${normalizeStr(cfg)}`;
      if (!uniquePairs.has(key)) {
        uniquePairs.set(key, { planId: sc.planId, configurationName: cfg });
      }
    }

    const planNameCache = new Map<string, string>();
    const out: ProgressReportItem[] = [];

    for (const { planId, configurationName } of uniquePairs.values()) {
      let planName = planNameCache.get(planId);
      if (!planName) {
        try {
          const plan = await this.getJson<any>(
            `${projectBaseUrl}/_apis/testplan/plans/${planId}?api-version=${API_VERSION}`
          );
          planName = String(plan?.name || `Test Plan ${planId}`).trim();
        } catch {
          planName = `Test Plan ${planId}`;
        }
        planNameCache.set(planId, planName);
      }

      out.push({ planId, planName, configurationName });
    }

    return out;
  }

  /**
   * Navega a la URL verificada /_testManagement/analytics/progressreport en modo headless (1440x900),
   * aplica ÚNICAMENTE los filtros de Test Plan + Configuration y toma el pantallazo de cada combinación.
   */
  private async captureProgressReports(items: ProgressReportItem[], outDir: string): Promise<void> {
    let page: Page | null = null;
    try {
      page = await this.context.newPage();
      page.setDefaultTimeout(12000);
      await page.setViewportSize({ width: 1440, height: 900 });

      const reportUrl = `${this.orgUrl}/${encodeURIComponent(
        this.defaultProject
      )}/_testManagement/analytics/progressreport`;

      await page.goto(reportUrl, { waitUntil: 'domcontentloaded', timeout: 35000 });
      await page.waitForSelector('text=Summary', { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(2000);

      for (const item of items) {
        try {
          // 1. Filtrar Test Plan (selector verificado: button[aria-label^="Test Plans"])
          await this.selectProgressFilter(
            page,
            'button[aria-label^="Test Plans"]',
            item.planName,
            true
          );
          await page.waitForTimeout(1200);

          // 2. Filtrar Configuration (selector verificado: button[aria-label^="Configuration"])
          if (item.configurationName) {
            await this.selectProgressFilter(
              page,
              'button[aria-label^="Configuration"]',
              item.configurationName,
              true
            );
            await page.waitForTimeout(1800);
          }

          // Quitar foco azul del botón de filtro sin hacer clic en enlaces de la página
          await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()).catch(() => {});
          await page.waitForSelector('svg', { timeout: 10000 }).catch(() => {});
          await page.waitForTimeout(1800);

          const safeCfg = (item.configurationName || 'all')
            .replace(/[\\/:*?"<>|\s]+/g, '_')
            .substring(0, 30);
          const filePath = path.join(outDir, `progress_report_${item.planId}_${safeCfg}.png`);
          await page.screenshot({ path: filePath, fullPage: false });
          item.screenshotPath = filePath;
        } catch (err: any) {
          console.warn(
            `\x1b[33m[Aviso Progress Report]\x1b[0m No se pudo capturar Progress Report para "${item.planName}" (${item.configurationName}): ${err.message}`
          );
        }
      }
    } finally {
      if (page) {
        await page.close().catch(() => {});
      }
    }
  }

  /**
   * Abre un dropdown específico de /_testManagement/analytics/progressreport, limpia cualquier
   * selección previa si difiere y selecciona exactamente `targetValue`.
   */
  private async selectProgressFilter(
    page: Page,
    triggerSelector: string,
    targetValue: string,
    clearExisting: boolean
  ): Promise<void> {
    const trigger = page.locator(triggerSelector).first();
    if (!(await trigger.isVisible().catch(() => false))) return;

    const currentText = normalizeStr((await trigger.innerText().catch(() => '')) || '');
    const targetNorm = normalizeStr(targetValue);
    if (currentText === targetNorm) {
      return;
    }

    await trigger.click();
    await page.waitForTimeout(600);

    // Desmarcar opciones previamente seleccionadas en el listbox abierto (si aplica)
    if (clearExisting) {
      const clearBtn = page
        .locator('.bolt-dropdown-callout button:has-text("Clear"), .bolt-callout-content button:has-text("Clear")')
        .first();
      if (await clearBtn.isVisible().catch(() => false)) {
        await clearBtn.click().catch(() => {});
        await page.waitForTimeout(300);
      } else {
        const checkedOpts = page.locator(
          '[role="listbox"] [role="option"][aria-selected="true"], .bolt-dropdown-callout [role="option"][aria-selected="true"]'
        );
        const checkedCount = await checkedOpts.count().catch(() => 0);
        for (let i = checkedCount - 1; i >= 0; i--) {
          const opt = checkedOpts.nth(i);
          const txt = normalizeStr((await opt.innerText().catch(() => '')) || '');
          if (txt !== targetNorm) {
            await opt.click().catch(() => {});
            await page.waitForTimeout(250);
          }
        }
      }
    }

    // Usar el buscador interno del dropdown si existe
    const searchInput = page
      .locator('.bolt-dropdown-callout input[type="text"], .bolt-callout-content input[type="text"], [role="dialog"] input')
      .first();
    if (await searchInput.isVisible().catch(() => false)) {
      await searchInput.fill(targetValue);
      await page.waitForTimeout(500);
    }

    // Seleccionar la opción exacta en el listbox
    const options = page.locator(
      '[role="listbox"] [role="option"], .bolt-dropdown-callout [role="option"], .bolt-callout-content [role="option"]'
    );
    const optCount = await options.count().catch(() => 0);
    let selected = false;

    for (let i = 0; i < optCount; i++) {
      const opt = options.nth(i);
      const txt = normalizeStr((await opt.innerText().catch(() => '')) || '');
      if (txt === targetNorm) {
        const isAlreadySelected = (await opt.getAttribute('aria-selected').catch(() => '')) === 'true';
        if (!isAlreadySelected) {
          await opt.click();
        }
        selected = true;
        break;
      }
    }

    if (!selected) {
      for (let i = 0; i < optCount; i++) {
        const opt = options.nth(i);
        const txt = normalizeStr((await opt.innerText().catch(() => '')) || '');
        if (txt.includes(targetNorm)) {
          const isAlreadySelected = (await opt.getAttribute('aria-selected').catch(() => '')) === 'true';
          if (!isAlreadySelected) {
            await opt.click();
          }
          break;
        }
      }
    }

    await page.waitForTimeout(400);
    await page.keyboard.press('Escape').catch(() => {});
    await page.waitForTimeout(400);
  }

  /**
   * Consulta escenarios ejecutados en el día por el usuario (misma lógica de daily-executions.ts),
   * resolviendo además el Test Plan y la Configuration exacta (ej. QA, Apitesting) de cada ejecución.
   */
  private async fetchDailyExecutedScenarios(
    dateStr: string,
    testerName: string,
    testerEmail: string,
    testerId: string
  ): Promise<DailyScenarioItem[]> {
    const projectBaseUrl = `${this.orgUrl}/${encodeURIComponent(this.defaultProject)}`;
    const dayStartBogota = new Date(`${dateStr}T00:00:00.000-05:00`);
    const dayEndBogota = new Date(`${dateStr}T23:59:59.999-05:00`);
    const minUtc = new Date(dayStartBogota.getTime() - 3 * 3600 * 1000).toISOString();
    const maxUtc = new Date(dayEndBogota.getTime() + 3 * 3600 * 1000).toISOString();

    // Catálogo de configuraciones del proyecto (id -> nombre, ej. 281 -> "QA", 282 -> "Apitesting")
    const configNameById = new Map<string, string>();
    try {
      const cfgData = await this.getJson<any>(
        `${projectBaseUrl}/_apis/testplan/configurations?api-version=${API_VERSION}`
      );
      for (const c of cfgData?.value || []) {
        if (c?.id && c?.name) {
          configNameById.set(String(c.id), String(c.name).trim());
        }
      }
    } catch {
      // Continuar sin catálogo previo
    }

    const runs: any[] = [];
    let continuationToken: string | undefined;
    try {
      do {
        const query: Record<string, string> = {
          minLastUpdatedDate: minUtc,
          maxLastUpdatedDate: maxUtc,
          '$top': '100',
          'api-version': API_VERSION,
        };
        if (continuationToken) query.continuationToken = continuationToken;
        const params = new URLSearchParams(query);
        const res = await this.context.request.get(`${projectBaseUrl}/_apis/test/runs?${params.toString()}`, {
          headers: this.headers,
          failOnStatusCode: false,
          timeout: 45000,
        });
        if (res.status() >= 400) break;
        const data = await res.json();
        for (const r of data?.value || []) runs.push(r);
        continuationToken = res.headers()['x-ms-continuationtoken'];
      } while (continuationToken);
    } catch {
      return [];
    }

    const rawExecs: {
      runId: number;
      resultId: number;
      testCaseId: string;
      title: string;
      outcome: string;
      executedAt: Date;
      planId?: string;
      configurationName?: string;
    }[] = [];

    const nameTokens = normalizeStr(testerName).split(/\s+/).filter(Boolean);

    await runWithConcurrency(runs, MAX_CONCURRENT, async (run) => {
      try {
        const url = `${projectBaseUrl}/_apis/test/Runs/${run.id}/results?detailsToInclude=None&$top=100&api-version=${API_VERSION}`;
        const data = await this.getJson<any>(url);
        for (const item of data?.value || []) {
          const rawTs =
            item.completedDate ||
            item.lastUpdatedDate ||
            item.startedDate ||
            run.completedDate ||
            run.lastUpdatedDate;
          if (!rawTs) continue;
          const dt = new Date(rawTs);
          if (toBogotaDateIso(dt.toISOString()) !== dateStr) continue;

          const by = item.runBy || item.lastUpdatedBy || run.owner || {};
          const byId = String(by.id || '').trim();
          const byName = String(by.displayName || '').trim();
          const byEmail = String(by.uniqueName || '').trim();

          const matches =
            (testerId && byId && testerId.toLowerCase() === byId.toLowerCase()) ||
            (testerEmail && byEmail && normalizeStr(testerEmail) === normalizeStr(byEmail)) ||
            (nameTokens.length > 0 &&
              nameTokens.every((tk) => normalizeStr(`${byName} ${byEmail}`).includes(tk)));

          if (!matches) continue;

          const planId = String(item.testPlan?.id || run.plan?.id || '').trim() || undefined;
          const cfgId = String(item.configuration?.id || '').trim();
          let configurationName =
            String(item.configuration?.name || configNameById.get(cfgId) || '').trim() || undefined;

          // Si el listado de resultados no incluyó el nombre/id de configuración, consultamos el detalle del resultado
          if (!configurationName && run.id && item.id) {
            try {
              const detail = await this.getJson<any>(
                `${projectBaseUrl}/_apis/test/Runs/${run.id}/results/${item.id}?api-version=${API_VERSION}`
              );
              const detailCfgId = String(detail?.configuration?.id || '').trim();
              configurationName =
                String(detail?.configuration?.name || configNameById.get(detailCfgId) || '').trim() ||
                undefined;
            } catch {
              // Ignorar si no está disponible
            }
          }

          rawExecs.push({
            runId: Number(run.id),
            resultId: Number(item.id || 0),
            testCaseId: String(item.testCase?.id || item.testCaseReferenceId || 'S/N').trim(),
            title: String(item.testCaseTitle || item.testCase?.name || run.name || 'Escenario').trim(),
            outcome: String(item.outcome || item.state || 'Executed').trim(),
            executedAt: dt,
            planId,
            configurationName,
          });
        }
      } catch {
        // Ignorar corrida puntual con error
      }
    });

    rawExecs.sort((a, b) => a.executedAt.getTime() - b.executedAt.getTime());

    // Aplicar misma regla: excluir Pending si el mismo TC tiene otro estado en el día
    const nonPendingTcs = new Set<string>();
    for (const e of rawExecs) {
      if (e.testCaseId !== 'S/N' && normalizeStr(e.outcome) !== 'pending') {
        nonPendingTcs.add(e.testCaseId);
      }
    }

    const filtered = rawExecs.filter(
      (e) => !(normalizeStr(e.outcome) === 'pending' && nonPendingTcs.has(e.testCaseId))
    );

    return filtered.map((e) => ({
      testCaseId: e.testCaseId,
      title: e.title,
      outcome: e.outcome,
      timeCo: formatBogotaTime(e.executedAt),
      planId: e.planId,
      configurationName: e.configurationName,
    }));
  }

  /**
   * Sube un pantallazo PNG a Azure DevOps y devuelve su URL para incrustarlo en un comentario.
   * (Usado únicamente cuando el usuario ejecuta con --apply y confirma el cierre).
   */
  async uploadScreenshot(project: string, filePath: string): Promise<string> {
    const fileName = path.basename(filePath);
    const buf = fs.readFileSync(filePath);
    const url = `${this.orgUrl}/${encodeURIComponent(project)}/_apis/wit/attachments?fileName=${encodeURIComponent(
      fileName
    )}&api-version=${API_VERSION}`;
    const res = await this.context.request.post(url, {
      headers: {
        ...this.headers,
        'Content-Type': 'application/octet-stream',
      },
      data: buf,
      failOnStatusCode: false,
      timeout: 45000,
    });
    const text = await res.text();
    if (res.status() >= 400) {
      throw new Error(`HTTP ${res.status()} al subir adjunto ${fileName}: ${text.substring(0, 200)}`);
    }
    const parsed = JSON.parse(text);
    return String(parsed.url || '');
  }

  /**
   * Publica un comentario HTML en el Discussion de una tarea.
   * (Usado únicamente cuando el usuario ejecuta con --apply y confirma el cierre).
   */
  async postComment(project: string, workItemId: number, htmlText: string): Promise<void> {
    const url = `${this.orgUrl}/${encodeURIComponent(
      project
    )}/_apis/wit/workItems/${workItemId}/comments?api-version=7.1-preview.4`;
    const res = await this.context.request.post(url, {
      headers: {
        ...this.headers,
        'Content-Type': 'application/json',
      },
      data: { text: htmlText },
      failOnStatusCode: false,
      timeout: 45000,
    });
    const text = await res.text();
    if (res.status() >= 400) {
      throw new Error(`HTTP ${res.status()} al comentar Work Item ${workItemId}: ${text.substring(0, 200)}`);
    }
  }

  private async getJson<T>(url: string): Promise<T> {
    const res = await this.context.request.get(url, {
      headers: this.headers,
      failOnStatusCode: false,
      timeout: 45000,
    });
    const text = await res.text();
    if (res.status() >= 400) {
      throw new Error(`HTTP ${res.status()} en GET ${url}: ${text.substring(0, 200)}`);
    }
    return JSON.parse(text) as T;
  }

  private async postJson<T>(url: string, body: any): Promise<T> {
    const res = await this.context.request.post(url, {
      headers: { ...this.headers, 'Content-Type': 'application/json' },
      data: body,
      failOnStatusCode: false,
      timeout: 45000,
    });
    const text = await res.text();
    if (res.status() >= 400) {
      throw new Error(`HTTP ${res.status()} en POST ${url}: ${text.substring(0, 200)}`);
    }
    return JSON.parse(text) as T;
  }
}
