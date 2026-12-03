import { Page } from 'playwright';

/**
 * Extractor de Bugs, escenarios linkeados/afectados y escenarios huérfanos
 * desde la API REST 7.1 de Azure DevOps reutilizando la sesión del navegador (.browser-session).
 */

const API_VERSION = '7.1';
const MAX_WIT_BATCH = 150;
const MAX_CONCURRENT_REQUESTS = 5;

export interface PlanUrlInfo {
  orgUrl: string;
  baseUrl: string;        // https://dev.azure.com/{org}/{projectEncoded}
  projectName: string;
  planId: number;
  suiteId?: number;
}

export interface LinkedScenarioInfo {
  id: string;
  title: string;
  outcome: string;        // Passed, Failed, Blocked, Active, etc.
  huId: string;
  huName: string;
  source: 'relation' | 'test-run' | 'both';
}

export interface BugRecord {
  id: string;
  huId: string;
  title: string;
  description: string;    // Texto plano limpio, sin imágenes ni HTML
  state: string;
  solucionado: string;    // Último comentario de Discussion con autor SOLO si state === "Listo"
  url: string;
  linkedScenarios: LinkedScenarioInfo[];
}

export interface OrphanScenario {
  id: string;
  title: string;
  outcome: string;        // Failed o Blocked
  huId: string;
  huName: string;
}

export interface BugsReportData {
  planId: number;
  planName: string;
  suiteId?: number;
  scopeId: string;        // ID de HU o Plan
  scopeName: string;      // Nombre de HU o Plan
  sourceUrl: string;
  projectName: string;
  generatedAt: Date;
  totalScenariosAnalyzed: number;
  bugs: BugRecord[];
  orphanScenarios: OrphanScenario[];
}

interface RawResponse {
  status: number;
  contentType: string;
  body: Buffer;
  continuationToken?: string;
}

interface SuiteSummary {
  id: number;
  name: string;
  parentSuiteId?: number;
  requirementId?: number;
  huId: string;
  huName: string;
}

interface ScenarioEntry {
  id: string;
  title: string;
  outcome: string;
  huId: string;
  huName: string;
  lastRunId: number;
  lastResultId: number;
  hasFailedOrBlockedRun: boolean;
  failedOrBlockedOutcome: string;
}

export function stripHtmlAndImages(html: string): string {
  if (!html) return '';
  let text = html;
  // Eliminar por completo etiquetas <img>, <script>, <style>
  text = text.replace(/<img\b[^>]*>/gi, ' ');
  text = text.replace(/<script\b[\s\S]*?<\/script>/gi, ' ');
  text = text.replace(/<style\b[\s\S]*?<\/style>/gi, ' ');
  // Convertir saltos de bloque en saltos de línea legibles
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n');
  text = text.replace(/<li\b[^>]*>/gi, '- ');
  // Remover el resto de etiquetas HTML
  text = text.replace(/<[^>]+>/g, ' ');
  // Decodificar entidades HTML comunes
  text = text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) ? String.fromCharCode(code) : '';
    });
  // Limpiar líneas y espacios redundantes
  return text
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

function normalizeText(s: string): string {
  return (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

function isFailedOrBlocked(outcome: string): boolean {
  const n = normalizeText(outcome);
  return n === 'failed' || n === 'blocked' || n.includes('fallid') || n.includes('bloquead');
}

function extractWorkItemIdFromUrl(url: string): string | null {
  const m = String(url || '').match(/\/workItems\/(\d+)/i);
  return m ? m[1] : null;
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

export class BugsApiExtractor {
  private info: PlanUrlInfo;

  constructor(private page: Page, private sourceUrl: string) {
    this.info = BugsApiExtractor.parsePlanUrl(sourceUrl);
  }

  static parsePlanUrl(raw: string): PlanUrlInfo {
    const u = new URL(raw.trim());
    const planId = Number(u.searchParams.get('planId'));
    const suiteIdParam = u.searchParams.get('suiteId');
    const suiteId = suiteIdParam ? Number(suiteIdParam) : undefined;

    if (!planId) {
      throw new Error('La URL no contiene el parámetro planId.');
    }

    const segs = u.pathname.split('/').filter(Boolean);
    let orgUrl: string;
    let baseUrl: string;
    let projectSeg: string;

    if (u.hostname.toLowerCase() === 'dev.azure.com') {
      if (segs.length < 2) {
        throw new Error('No se pudo identificar organización y proyecto en la URL.');
      }
      orgUrl = `${u.origin}/${segs[0]}`;
      projectSeg = segs[1];
      baseUrl = `${u.origin}/${segs[0]}/${segs[1]}`;
    } else {
      if (segs.length < 1) {
        throw new Error('No se pudo identificar el proyecto en la URL.');
      }
      orgUrl = u.origin;
      projectSeg = segs[0];
      baseUrl = `${u.origin}/${segs[0]}`;
    }

    return {
      orgUrl,
      baseUrl,
      projectName: decodeURIComponent(projectSeg),
      planId,
      suiteId: suiteId && !Number.isNaN(suiteId) ? suiteId : undefined,
    };
  }

  async ensureAuthenticated(): Promise<void> {
    console.log(`\x1b[34m[Paso 1]\x1b[0m Validando sesión en Azure DevOps: ${this.sourceUrl}`);
    await this.page.goto(this.sourceUrl, { waitUntil: 'domcontentloaded' });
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
      console.log('\x1b[32m[Autenticación]\x1b[0m Sesión completada con éxito.');
      await this.page.waitForLoadState('domcontentloaded');
      await this.page.waitForTimeout(1500);
    }
  }

  async extract(): Promise<BugsReportData> {
    const { planId, suiteId } = this.info;

    // 1. Obtener Plan y todas las Suites
    console.log('\x1b[34m[Paso 2]\x1b[0m Consultando Test Plan y Suites...');
    const plan = await this.getJson<any>(`testplan/plans/${planId}`).catch(() => null);
    const planName = String(plan?.name || `Test Plan ${planId}`).trim();
    const rootSuiteId = Number(plan?.rootSuite?.id || 0);

    const allSuitesRaw = await this.getAllSuites(planId);
    const targetSuites = this.selectTargetSuites(allSuitesRaw, suiteId, rootSuiteId);

    if (targetSuites.length === 0) {
      throw new Error(`No se encontraron suites válidas para planId=${planId}${suiteId ? ` / suiteId=${suiteId}` : ''}.`);
    }

    // Determinar alcance (HU específica o Plan completo)
    let scopeId = String(planId);
    let scopeName = planName;
    if (suiteId && suiteId !== rootSuiteId) {
      const mainSuite = targetSuites.find((s) => s.id === suiteId) || targetSuites[0];
      scopeId = mainSuite.huId !== 'S/N' ? mainSuite.huId : String(mainSuite.id);
      scopeName = mainSuite.huName || mainSuite.name;
    }

    console.log(`\x1b[32m[Alcance]\x1b[0m \x1b[1m${scopeId} - ${scopeName}\x1b[0m (${targetSuites.length} suite(s) a analizar)`);

    // 2. Obtener todos los Test Points (Escenarios) de las suites seleccionadas
    console.log('\x1b[34m[Paso 3]\x1b[0m Consultando escenarios (Test Points) de las suites...');
    const scenariosMap = new Map<string, ScenarioEntry>();
    const huIdsInScope = new Set<string>();

    for (const s of targetSuites) {
      if (s.huId && s.huId !== 'S/N' && /^\d+$/.test(s.huId)) {
        huIdsInScope.add(s.huId);
      }
      const points = await this.getTestPoints(planId, s.id);
      for (const pt of points) {
        const tcId = String(pt.testCaseReference?.id || '').trim();
        if (!tcId) continue;
        const outcome = String(pt.results?.outcome || 'Active').trim();
        const failedOrBlocked = isFailedOrBlocked(outcome);
        const existing = scenariosMap.get(tcId);

        if (!existing) {
          scenariosMap.set(tcId, {
            id: tcId,
            title: String(pt.testCaseReference?.name || `Test Case ${tcId}`).trim(),
            outcome,
            huId: s.huId,
            huName: s.huName,
            lastRunId: Number(pt.results?.lastTestRunId || 0),
            lastResultId: Number(pt.results?.lastResultId || 0),
            hasFailedOrBlockedRun: failedOrBlocked,
            failedOrBlockedOutcome: failedOrBlocked ? outcome : '',
          });
        } else if (failedOrBlocked && !existing.hasFailedOrBlockedRun) {
          existing.hasFailedOrBlockedRun = true;
          existing.failedOrBlockedOutcome = outcome;
          existing.outcome = outcome;
        }
      }
    }

    const scenarios = Array.from(scenariosMap.values());
    console.log(`\x1b[36m[Info]\x1b[0m Escenarios encontrados: ${scenarios.length}`);

    // 3. Buscar Bugs asociados por dos vías complementarias:
    //    (A) Relaciones de Work Items en los Test Cases y en las HUs ($expand=Relations)
    //    (B) Bugs asociados en los resultados de ejecución (Test Runs / Results con detailsToInclude=WorkItems)
    console.log('\x1b[34m[Paso 4]\x1b[0m Buscando Bugs linkeados a escenarios, HUs y ejecuciones...');

    // Mapas: bugId -> Set<tcId> y origen
    const bugToTcRelation = new Map<string, Set<string>>();
    const bugToTcRun = new Map<string, Set<string>>();
    const bugToHuIds = new Map<string, Set<string>>();
    const candidateWorkItemIds = new Set<string>();

    const addMapSet = (map: Map<string, Set<string>>, key: string, val: string) => {
      if (!map.has(key)) map.set(key, new Set());
      map.get(key)!.add(val);
    };

    // 3A. Relaciones de Test Cases y HUs
    const tcIds = scenarios.map((s) => s.id).filter((id) => /^\d+$/.test(id));
    const tcWorkItems = await this.getWorkItemsBatch(tcIds, true);
    for (const wi of tcWorkItems) {
      const tcId = String(wi.id);
      const rels: any[] = wi.relations || [];
      for (const rel of rels) {
        const targetId = extractWorkItemIdFromUrl(rel.url);
        if (!targetId || targetId === tcId) continue;
        candidateWorkItemIds.add(targetId);
        addMapSet(bugToTcRelation, targetId, tcId);
      }
    }

    const huWorkItems = await this.getWorkItemsBatch(Array.from(huIdsInScope), true);
    for (const wi of huWorkItems) {
      const huId = String(wi.id);
      const rels: any[] = wi.relations || [];
      for (const rel of rels) {
        const targetId = extractWorkItemIdFromUrl(rel.url);
        if (!targetId || targetId === huId) continue;
        candidateWorkItemIds.add(targetId);
        addMapSet(bugToHuIds, targetId, huId);
      }
    }

    // 3B. Resultados de ejecución (última corrida de cada Test Point + corridas del plan)
    const runIdsToInspect = new Set<number>();
    for (const sc of scenarios) {
      if (sc.lastRunId > 0) runIdsToInspect.add(sc.lastRunId);
    }

    // También consultamos las corridas del plan para capturar Bugs de corridas históricas
    // aunque el escenario ya esté 100% Passed en su última corrida.
    const planRuns = await this.getPlanRuns(planId);
    for (const r of planRuns) {
      if (r?.id) runIdsToInspect.add(Number(r.id));
    }

    console.log(`\x1b[36m[Info]\x1b[0m Inspeccionando ${runIdsToInspect.size} corrida(s) de ejecución en busca de Bugs asociados y fallos...`);

    const runIdList = Array.from(runIdsToInspect);
    await runWithConcurrency(runIdList, MAX_CONCURRENT_REQUESTS, async (runId) => {
      const results = await this.getRunResultsWithWorkItems(runId);
      for (const res of results) {
        const tcId = String(res.testCase?.id || '').trim();
        if (!tcId || !scenariosMap.has(tcId)) continue;

        const resOutcome = String(res.outcome || '').trim();
        const sc = scenariosMap.get(tcId)!;

        // Registrar si el escenario tuvo algún run en Failed o Blocked
        if (isFailedOrBlocked(resOutcome)) {
          sc.hasFailedOrBlockedRun = true;
          if (!sc.failedOrBlockedOutcome) {
            sc.failedOrBlockedOutcome = resOutcome;
          }
        }

        const assocBugs: any[] = res.associatedBugs || [];
        for (const b of assocBugs) {
          const bugId = String(b?.id || '').trim();
          if (!bugId) continue;
          candidateWorkItemIds.add(bugId);
          addMapSet(bugToTcRun, bugId, tcId);
        }
      }
    });

    // 4. Obtener detalles de los Work Items candidatos y filtrar estrictamente los que son tipo "Bug"
    console.log(`\x1b[34m[Paso 5]\x1b[0m Resolviendo detalles de Work Items candidatos (${candidateWorkItemIds.size})...`);
    const candidateWIs = await this.getWorkItemsBatch(Array.from(candidateWorkItemIds), true);
    const bugWIs = candidateWIs.filter(
      (wi) => normalizeText(wi?.fields?.['System.WorkItemType']) === 'bug'
    );

    console.log(`\x1b[32m[Bugs Detectados]\x1b[0m ${bugWIs.length} bug(s) encontrado(s).`);

    // 5. Construir registros finales de Bugs (incluyendo último comentario de Discussion si Estado === "Listo")
    const scenarioHasAnyBug = new Set<string>();
    const bugs: BugRecord[] = [];

    // También identificar todos los IDs de HU posibles en las relaciones de cada Bug
    const extraParentIds = new Set<string>();
    for (const wi of bugWIs) {
      const rels: any[] = wi.relations || [];
      for (const rel of rels) {
        const relId = extractWorkItemIdFromUrl(rel.url);
        if (!relId) continue;
        // Si apunta a un escenario de nuestro alcance, también lo registramos
        if (scenariosMap.has(relId)) {
          addMapSet(bugToTcRelation, String(wi.id), relId);
        } else if (rel.rel === 'System.LinkTypes.Hierarchy-Reverse') {
          extraParentIds.add(relId);
        }
      }
    }

    const parentWIs = await this.getWorkItemsBatch(Array.from(extraParentIds), false);
    const parentTypeMap = new Map<string, string>();
    for (const pwi of parentWIs) {
      parentTypeMap.set(String(pwi.id), String(pwi.fields?.['System.WorkItemType'] || ''));
    }

    await runWithConcurrency(bugWIs, MAX_CONCURRENT_REQUESTS, async (wi) => {
      const bugId = String(wi.id);
      const fields = wi.fields || {};
      const title = String(fields['System.Title'] || `Bug ${bugId}`).trim();
      const state = String(fields['System.State'] || '').trim();

      // Combinar ReproSteps y Description en texto plano limpio sin imágenes
      const reproClean = stripHtmlAndImages(String(fields['Microsoft.VSTS.TCM.ReproSteps'] || ''));
      const descClean = stripHtmlAndImages(String(fields['System.Description'] || ''));
      let description = '';
      if (reproClean && descClean && reproClean !== descClean) {
        description = `${reproClean}\n${descClean}`;
      } else {
        description = reproClean || descClean || 'Sin descripción registrada.';
      }

      // Si está en estado "Listo", consultar el último comentario de Discussion con autor
      let solucionado = '';
      if (normalizeText(state) === 'listo') {
        solucionado = await this.getLastDiscussionComment(bugId);
      }

      // Reconstruir lista de escenarios linkeados / bloqueados / fallidos asociados a este Bug
      const fromRel = bugToTcRelation.get(bugId) || new Set<string>();
      const fromRun = bugToTcRun.get(bugId) || new Set<string>();
      const allTcIdsForBug = new Set<string>([...fromRel, ...fromRun]);

      const linkedScenarios: LinkedScenarioInfo[] = [];
      const huCandidates = new Set<string>(bugToHuIds.get(bugId) || []);

      for (const tcId of allTcIdsForBug) {
        const sc = scenariosMap.get(tcId);
        if (!sc) continue;
        scenarioHasAnyBug.add(tcId);
        if (sc.huId && sc.huId !== 'S/N') huCandidates.add(sc.huId);

        const inRel = fromRel.has(tcId);
        const inRun = fromRun.has(tcId);
        linkedScenarios.push({
          id: sc.id,
          title: sc.title,
          outcome: sc.outcome,
          huId: sc.huId,
          huName: sc.huName,
          source: inRel && inRun ? 'both' : inRun ? 'test-run' : 'relation',
        });
      }

      // Si no había HU desde los escenarios, verificar el Parent directo del Bug
      if (huCandidates.size === 0) {
        const rels: any[] = wi.relations || [];
        for (const rel of rels) {
          if (rel.rel === 'System.LinkTypes.Hierarchy-Reverse') {
            const pId = extractWorkItemIdFromUrl(rel.url);
            if (pId) {
              const pType = normalizeText(parentTypeMap.get(pId) || '');
              if (!pType || pType.includes('story') || pType.includes('historia') || pType.includes('backlog')) {
                huCandidates.add(pId);
              }
            }
          }
        }
      }

      // Fallback final al scopeId si es una HU numérica
      if (huCandidates.size === 0 && /^\d+$/.test(scopeId) && scopeId !== String(planId)) {
        huCandidates.add(scopeId);
      }

      linkedScenarios.sort((a, b) => Number(a.id) - Number(b.id));

      bugs.push({
        id: bugId,
        huId: huCandidates.size > 0 ? Array.from(huCandidates).join(', ') : 'S/N',
        title,
        description,
        state,
        solucionado,
        url: `${this.info.baseUrl}/_workitems/edit/${bugId}`,
        linkedScenarios,
      });
    });

    bugs.sort((a, b) => Number(a.id) - Number(b.id));

    // 6. Escenarios Huérfanos: tienen run en Failed o Blocked pero SIN ningún bug asociado
    const orphanScenarios: OrphanScenario[] = [];
    for (const sc of scenarios) {
      const isCurrentlyFailedOrBlocked = isFailedOrBlocked(sc.outcome);
      if ((sc.hasFailedOrBlockedRun || isCurrentlyFailedOrBlocked) && !scenarioHasAnyBug.has(sc.id)) {
        orphanScenarios.push({
          id: sc.id,
          title: sc.title,
          outcome: isCurrentlyFailedOrBlocked ? sc.outcome : sc.failedOrBlockedOutcome || sc.outcome,
          huId: sc.huId,
          huName: sc.huName,
        });
      }
    }
    orphanScenarios.sort((a, b) => Number(a.id) - Number(b.id));

    return {
      planId,
      planName,
      suiteId,
      scopeId,
      scopeName,
      sourceUrl: this.sourceUrl,
      projectName: this.info.projectName,
      generatedAt: new Date(),
      totalScenariosAnalyzed: scenarios.length,
      bugs,
      orphanScenarios,
    };
  }

  // ---------------------------------------------------------------------------
  // Consultas específicas a Azure DevOps REST API 7.1
  // ---------------------------------------------------------------------------

  private async getAllSuites(planId: number): Promise<SuiteSummary[]> {
    const out: SuiteSummary[] = [];
    let continuationToken: string | undefined;

    do {
      const query: Record<string, string> = {};
      if (continuationToken) query.continuationToken = continuationToken;
      const { data, continuationToken: next } = await this.getJsonWithToken<any>(
        `testplan/Plans/${planId}/suites`,
        query
      );

      for (const s of data?.value || []) {
        const rawName = String(s.name || '').trim();
        const reqId = s.requirementId ? Number(s.requirementId) : undefined;
        let huId = reqId ? String(reqId) : 'S/N';
        let huName = rawName;

        const m = rawName.match(/^(\d{4,})\s*[:\-–]\s*(.+)$/);
        if (m) {
          if (huId === 'S/N') huId = m[1];
          huName = m[2].trim();
        }

        out.push({
          id: Number(s.id),
          name: rawName,
          parentSuiteId: s.parentSuite?.id ? Number(s.parentSuite.id) : undefined,
          requirementId: reqId,
          huId,
          huName,
        });
      }
      continuationToken = next;
    } while (continuationToken);

    return out;
  }

  private selectTargetSuites(
    allSuites: SuiteSummary[],
    suiteId: number | undefined,
    rootSuiteId: number
  ): SuiteSummary[] {
    if (!suiteId || suiteId === rootSuiteId) {
      return allSuites;
    }

    // Incluir la suite seleccionada y todas sus sub-suites descendientes
    const selectedIds = new Set<number>([suiteId]);
    let added = true;
    while (added) {
      added = false;
      for (const s of allSuites) {
        if (s.parentSuiteId && selectedIds.has(s.parentSuiteId) && !selectedIds.has(s.id)) {
          selectedIds.add(s.id);
          added = true;
        }
      }
    }

    return allSuites.filter((s) => selectedIds.has(s.id));
  }

  private async getTestPoints(planId: number, suiteId: number): Promise<any[]> {
    const all: any[] = [];
    let continuationToken: string | undefined;

    do {
      const query: Record<string, string> = {};
      if (continuationToken) query.continuationToken = continuationToken;
      const { data, continuationToken: next } = await this.getJsonWithToken<any>(
        `testplan/Plans/${planId}/Suites/${suiteId}/TestPoint`,
        query
      ).catch(() => ({ data: { value: [] }, continuationToken: undefined }));

      for (const pt of data?.value || []) {
        all.push(pt);
      }
      continuationToken = next;
    } while (continuationToken);

    return all;
  }

  private async getPlanRuns(planId: number): Promise<any[]> {
    const all: any[] = [];
    try {
      let continuationToken: string | undefined;
      let pages = 0;
      do {
        const query: Record<string, string> = {
          planIds: String(planId),
          '$top': '100',
        };
        if (continuationToken) query.continuationToken = continuationToken;

        const { data, continuationToken: next } = await this.getJsonWithToken<any>(
          'test/runs',
          query
        );
        for (const r of data?.value || []) {
          all.push(r);
        }
        continuationToken = next;
        pages++;
      } while (continuationToken && pages < 15);
    } catch {
      // Si el endpoint requiere ventana de fechas en alguna configuración, seguimos con lastTestRunId
    }
    return all;
  }

  private async getRunResultsWithWorkItems(runId: number): Promise<any[]> {
    try {
      const data = await this.getJson<any>(`test/Runs/${runId}/results`, {
        detailsToInclude: 'WorkItems',
        '$top': '100',
      });
      return data?.value || [];
    } catch {
      return [];
    }
  }

  private async getWorkItemsBatch(ids: string[], expandRelations: boolean): Promise<any[]> {
    const uniqueIds = Array.from(new Set(ids.filter((id) => /^\d+$/.test(id))));
    if (uniqueIds.length === 0) return [];

    const all: any[] = [];
    for (let i = 0; i < uniqueIds.length; i += MAX_WIT_BATCH) {
      const batch = uniqueIds.slice(i, i + MAX_WIT_BATCH);
      const query: Record<string, string> = {
        ids: batch.join(','),
        errorPolicy: 'Omit',
      };
      if (expandRelations) {
        query['$expand'] = 'Relations';
      }
      try {
        const data = await this.getJson<any>('wit/workitems', query);
        for (const wi of data?.value || []) {
          if (wi && wi.id) all.push(wi);
        }
      } catch {
        // Continuar con los siguientes lotes
      }
    }
    return all;
  }

  private async getLastDiscussionComment(bugId: string): Promise<string> {
    const versions = ['7.1-preview.4', '7.1-preview.3', '7.0-preview.3'];

    for (const ver of versions) {
      try {
        const params = new URLSearchParams({ 'api-version': ver });
        const url = `${this.info.baseUrl}/_apis/wit/workItems/${bugId}/comments?${params.toString()}`;
        const res = await this.rawGet(url, 'application/json');
        if (res.status >= 400 || res.contentType.includes('text/html')) continue;

        const data = JSON.parse(res.body.toString('utf8'));
        const comments: any[] = data?.comments || data?.value || [];
        if (comments.length === 0) return '';

        // Ordenar por fecha de creación ascendente y tomar el último comentario
        comments.sort((a, b) => {
          const da = new Date(a.createdDate || a.modifiedDate || 0).getTime();
          const db = new Date(b.createdDate || b.modifiedDate || 0).getTime();
          return da - db;
        });

        const last = comments[comments.length - 1];
        const cleanText = stripHtmlAndImages(String(last.text || ''));
        const author = String(
          last.createdBy?.displayName || last.modifiedBy?.displayName || 'Desconocido'
        ).trim();

        if (!cleanText) return '';
        return `${author}: ${cleanText}`;
      } catch {
        // Probar siguiente versión preview
      }
    }

    return '';
  }

  // ---------------------------------------------------------------------------
  // HTTP con la sesión del navegador
  // ---------------------------------------------------------------------------

  private buildApiUrl(relPath: string, query: Record<string, string> = {}): string {
    const params = new URLSearchParams({ ...query, 'api-version': API_VERSION });
    return `${this.info.baseUrl}/_apis/${relPath}?${params.toString()}`;
  }

  private async getJson<T>(relPath: string, query: Record<string, string> = {}): Promise<T> {
    return (await this.getJsonWithToken<T>(relPath, query)).data;
  }

  private async getJsonWithToken<T>(
    relPath: string,
    query: Record<string, string> = {}
  ): Promise<{ data: T; continuationToken?: string }> {
    const url = this.buildApiUrl(relPath, query);
    const res = await this.rawGet(url, 'application/json');

    if (res.contentType.includes('text/html') || res.status === 203) {
      throw new Error('La sesión del navegador no es válida para la API (respuesta de login). Inicia sesión nuevamente.');
    }
    if (res.status >= 400) {
      const snippet = res.body.toString('utf8').substring(0, 200);
      throw new Error(`HTTP ${res.status} en ${relPath}: ${snippet}`);
    }
    return { data: JSON.parse(res.body.toString('utf8')) as T, continuationToken: res.continuationToken };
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
        timeout: 60000,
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
