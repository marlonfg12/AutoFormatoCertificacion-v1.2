import fs from 'fs';
import path from 'path';
import { BugsReportData } from './bugs-extractor';

function formatBogotaDateTime(date: Date): string {
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(date);
}

function escapeMdCell(value: string): string {
  if (!value) return '';
  return value
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, '<br>')
    .trim();
}

function escapeCsvField(value: string): string {
  const clean = (value || '').replace(/\r?\n/g, ' ').trim();
  const escaped = clean.replace(/"/g, '""');
  return `"${escaped}"`;
}

function sanitizeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .substring(0, 70);
}

export class BugsReportGenerator {
  /**
   * Genera el archivo Markdown (.md) con las 5 secciones y el archivo CSV (.csv)
   * con la base completa de Bugs.
   */
  static generate(
    data: BugsReportData,
    targetDir: string
  ): { mdPath: string; csvPath: string } {
    if (!fs.existsSync(targetDir)) {
      fs.mkdirSync(targetDir, { recursive: true });
    }

    const baseStem = sanitizeFileName(`Reporte_Bugs_${data.scopeId}_${data.scopeName}`);
    const mdPath = path.join(targetDir, `${baseStem}.md`);
    const csvPath = path.join(targetDir, `${baseStem}.csv`);

    const mdContent = this.buildMarkdown(data);
    const csvContent = this.buildCsv(data);

    fs.writeFileSync(mdPath, mdContent, 'utf8');
    // UTF-8 con BOM para que Excel en Windows muestre tildes y ñ correctamente
    fs.writeFileSync(csvPath, '\uFEFF' + csvContent, 'utf8');

    return { mdPath, csvPath };
  }

  private static buildMarkdown(data: BugsReportData): string {
    const lines: string[] = [];
    const generatedStr = formatBogotaDateTime(data.generatedAt);

    lines.push(`# Reporte de Bugs y Novedades — ${data.scopeId} : ${data.scopeName}`);
    lines.push('');
    lines.push(`- **Proyecto:** ${data.projectName}`);
    lines.push(`- **Test Plan:** ${data.planName} (ID: \`${data.planId}\`${data.suiteId ? ` | Suite ID: \`${data.suiteId}\`` : ''})`);
    lines.push(`- **URL consultada:** ${data.sourceUrl}`);
    lines.push(`- **Fecha de generación (CO):** ${generatedStr}`);
    lines.push(`- **Escenarios analizados:** ${data.totalScenariosAnalyzed}`);
    lines.push(`- **Total Bugs encontrados:** ${data.bugs.length}`);
    lines.push(`- **Escenarios huérfanos (Failed/Blocked sin Bug):** ${data.orphanScenarios.length}`);
    lines.push('');
    lines.push('---');
    lines.push('');

    // =========================================================================
    // SECCIÓN 1: BUGS POR CASO
    // =========================================================================
    lines.push('## 1. Bugs por Caso (Escenarios Linkeados / Bloqueados / Fallidos)');
    lines.push('');

    if (data.bugs.length === 0) {
      lines.push('_No se encontraron Bugs asociados a los escenarios o HUs de este alcance._');
      lines.push('');
    } else {
      for (const bug of data.bugs) {
        lines.push(`### Bug [${bug.id}](${bug.url}) — ${bug.title} \`(${bug.state || 'Sin estado'})\``);
        lines.push('');

        if (bug.linkedScenarios.length === 0) {
          lines.push('_Sin escenarios linkeados directamente (Bug asociado a nivel de HU)._');
          lines.push('');
        } else {
          lines.push('| ID Escenario | Título del Escenario | Estado Actual | ID HU |');
          lines.push('| :--- | :--- | :--- | :--- |');
          for (const sc of bug.linkedScenarios) {
            lines.push(
              `| ${escapeMdCell(sc.id)} | ${escapeMdCell(sc.title)} | ${escapeMdCell(sc.outcome)} | ${escapeMdCell(sc.huId)} |`
            );
          }
          lines.push('');
        }
      }
    }

    lines.push('---');
    lines.push('');

    // =========================================================================
    // SECCIÓN 2: BASE COMPLETA DE BUGS
    // =========================================================================
    lines.push('## 2. Base Completa de Bugs');
    lines.push('');

    if (data.bugs.length === 0) {
      lines.push('_No hay Bugs registrados para listar en esta sección._');
      lines.push('');
    } else {
      lines.push('| ID Bug | ID HU | Título | Descripción | Estado | Solucionado |');
      lines.push('| :--- | :--- | :--- | :--- | :--- | :--- |');
      for (const bug of data.bugs) {
        lines.push(
          `| [${bug.id}](${bug.url}) | ${escapeMdCell(bug.huId)} | ${escapeMdCell(bug.title)} | ${escapeMdCell(bug.description)} | ${escapeMdCell(bug.state)} | ${escapeMdCell(bug.solucionado)} |`
        );
      }
      lines.push('');
    }

    lines.push('---');
    lines.push('');

    // =========================================================================
    // SECCIÓN 3: ESCENARIOS HUÉRFANOS
    // =========================================================================
    lines.push('## 3. Escenarios Huérfanos (Failed o Blocked sin Bug asociado)');
    lines.push('');

    if (data.orphanScenarios.length === 0) {
      lines.push('_No se encontraron escenarios en estado Failed o Blocked sin Bug asociado._');
      lines.push('');
    } else {
      lines.push('| ID Escenario | Título | Estado | ID HU |');
      lines.push('| :--- | :--- | :--- | :--- |');
      for (const sc of data.orphanScenarios) {
        lines.push(
          `| ${escapeMdCell(sc.id)} | ${escapeMdCell(sc.title)} | ${escapeMdCell(sc.outcome)} | ${escapeMdCell(sc.huId)} |`
        );
      }
      lines.push('');
    }

    lines.push('---');
    lines.push('');

    // =========================================================================
    // SECCIÓN 4: BUGS FUNCIONALES Y NO FUNCIONALES (Vacía por defecto — IA /Analisis-bugs)
    // =========================================================================
    lines.push('## 4. Bugs Funcionales y Bugs No Funcionales');
    lines.push('');
    lines.push('<!-- IA:SECCION_4_INICIO -->');
    lines.push('_Pendiente de análisis con IA. Ejecuta `/Analisis-bugs` para clasificar y diligenciar esta sección._');
    lines.push('');
    lines.push('### Bugs Funcionales');
    lines.push('');
    lines.push('| ID | Título |');
    lines.push('| :--- | :--- |');
    lines.push('');
    lines.push('### Bugs No Funcionales');
    lines.push('');
    lines.push('| ID | Título |');
    lines.push('| :--- | :--- |');
    lines.push('<!-- IA:SECCION_4_FIN -->');
    lines.push('');
    lines.push('---');
    lines.push('');

    // =========================================================================
    // SECCIÓN 5: BUGS POR MÓDULOS (Vacía por defecto — IA /Analisis-bugs)
    // =========================================================================
    lines.push('## 5. Bugs por Módulos');
    lines.push('');
    lines.push('<!-- IA:SECCION_5_INICIO -->');
    lines.push('_Pendiente de análisis con IA. Ejecuta `/Analisis-bugs` para agrupar los bugs por módulo en esta sección._');
    lines.push('');
    lines.push('| ID | Título |');
    lines.push('| :--- | :--- |');
    lines.push('<!-- IA:SECCION_5_FIN -->');
    lines.push('');

    return lines.join('\n');
  }

  private static buildCsv(data: BugsReportData): string {
    const header = [
      'ID',
      'ID HU',
      'Titulo',
      'Description',
      'IDs Escenarios Afectados',
      'Estado',
      'Solucionado',
    ].join(',');

    const rows = data.bugs.map((bug) => {
      const scenarioIds = bug.linkedScenarios.map((s) => s.id).join('; ');
      return [
        escapeCsvField(bug.id),
        escapeCsvField(bug.huId),
        escapeCsvField(bug.title),
        escapeCsvField(bug.description),
        escapeCsvField(scenarioIds),
        escapeCsvField(bug.state),
        escapeCsvField(bug.solucionado),
      ].join(',');
    });

    return [header, ...rows].join('\r\n') + '\r\n';
  }
}
