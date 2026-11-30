import readline from 'readline';
import path from 'path';
import fs from 'fs';
import { BrowserManager } from './browser';
import { BugsApiExtractor } from './bugs-extractor';
import { BugsReportGenerator } from './bugs-report-generator';
import { resolveBaseOutputDir, resolveHuFolder } from './storage';

function promptUser(query: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(query, (ans) => { rl.close(); res(ans.trim()); }));
}

async function main() {
  console.log('\n\x1b[36m==================================================================\x1b[0m');
  console.log('\x1b[1m\x1b[36m  EXTRACTOR DE BUGS Y NOVEDADES DE TEST PLAN (MD + CSV)           \x1b[0m');
  console.log('\x1b[36m==================================================================\x1b[0m\n');

  let targetUrl = process.argv.slice(2).find((a) => a.startsWith('http')) || '';
  if (!targetUrl) {
    console.log('\x1b[33mPor favor ingresa la URL del Test Plan o de la Suite de la HU:\x1b[0m');
    console.log('\x1b[90m(Ejemplo: https://dev.azure.com/interrapidisimo/PL%20-%20Portal%20Clientes/_testPlans/execute?planId=123456&suiteId=789012)\x1b[0m\n');
    targetUrl = await promptUser('URL del Test Plan / HU > ');
  }

  if (!targetUrl || !targetUrl.startsWith('http')) {
    console.error('\x1b[31m[Error] URL inválida. Debe comenzar con http:// o https://\x1b[0m');
    process.exit(1);
  }

  const startTime = Date.now();
  // Carpeta fija dentro del workspace para que el comando IA /Analisis-bugs siempre los encuentre
  const workspaceBugsDir = path.resolve(process.cwd(), 'output', 'bugs');

  try {
    const page = await BrowserManager.getPage();
    const extractor = new BugsApiExtractor(page, targetUrl);
    await extractor.ensureAuthenticated();

    const reportData = await extractor.extract();

    // 1. Generar .md y .csv en output/bugs dentro del proyecto
    const { mdPath, csvPath } = BugsReportGenerator.generate(reportData, workspaceBugsDir);

    // 2. Si OUTPUT_PATH (Google Drive / carpeta compartida) está configurado y es distinto,
    //    también guardamos una copia en la carpeta de la HU correspondiente
    let sharedCopyDir: string | null = null;
    try {
      const baseOutputDir = resolveBaseOutputDir();
      const localDefaultOutput = path.resolve(process.cwd(), 'output');
      if (path.resolve(baseOutputDir).toLowerCase() !== localDefaultOutput.toLowerCase()) {
        const huFolder = resolveHuFolder(baseOutputDir, reportData.scopeId, reportData.scopeName);
        fs.copyFileSync(mdPath, path.join(huFolder, path.basename(mdPath)));
        fs.copyFileSync(csvPath, path.join(huFolder, path.basename(csvPath)));
        sharedCopyDir = huFolder;
      }
    } catch (copyErr: any) {
      console.warn(`\x1b[33m[Aviso]\x1b[0m No se pudo copiar a la carpeta compartida: ${copyErr.message}`);
    }

    await BrowserManager.close();

    const duration = Math.round((Date.now() - startTime) / 1000);
    console.log('\n\x1b[32m==================================================================\x1b[0m');
    console.log(`\x1b[1m\x1b[32m  REPORTE DE BUGS GENERADO EXITOSAMENTE EN ${duration} SEGUNDOS\x1b[0m`);
    console.log('\x1b[32m==================================================================\x1b[0m');
    console.log(`\n📌 Alcance          : \x1b[1m${reportData.scopeId} - ${reportData.scopeName}\x1b[0m`);
    console.log(`📊 Escenarios       : ${reportData.totalScenariosAnalyzed}`);
    console.log(`🐞 Bugs encontrados : \x1b[1m${reportData.bugs.length}\x1b[0m`);
    console.log(`⚠  Huérfanos        : \x1b[33m${reportData.orphanScenarios.length}\x1b[0m (Failed/Blocked sin Bug)`);
    console.log(`\n📄 Reporte Markdown : \x1b[36m${mdPath}\x1b[0m`);
    console.log(`📊 Base CSV         : \x1b[36m${csvPath}\x1b[0m`);
    if (sharedCopyDir) {
      console.log(`☁  Copia compartida : \x1b[33m${sharedCopyDir}\x1b[0m`);
    }
    console.log('\n\x1b[90mSiguiente paso (opcional): ejecuta /Analisis-bugs en tu asistente IA para diligenciar las secciones 4 y 5 del Markdown.\x1b[0m\n');
  } catch (error: any) {
    console.error('\x1b[31m\n[Error]\x1b[0m', error.message || error);
    await BrowserManager.close();
    process.exit(1);
  }
}

main();
