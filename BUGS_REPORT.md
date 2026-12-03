# Módulo de Reporte de Bugs y Novedades (`npm run bugs`) + Análisis IA (`/Analisis-bugs`)

> **Fuente única de verdad** sobre el funcionamiento, arquitectura, estructura de salidas (`.md` y `.csv`), reglas de extracción e integración con el agente IA `/Analisis-bugs`.

---

## 1. Propósito del Módulo

Extraer de forma independiente todos los **Bugs** y **escenarios afectados o huérfanos** de un Test Plan o de una Suite de Historia de Usuario (HU) en Azure DevOps —ya sea en medio del ciclo de pruebas o cuando el plan ya quedó 100% exitoso— generando:
1. Un **reporte Markdown (`.md`)** estructurado para lectura ejecutiva rápida y análisis con IA.
2. Una **base tabular CSV (`.csv`)** lista para abrir y filtrar en Excel.

Funciona completamente **separado** del generador de formatos Word (`npm start`) y del monitor diario (`npm run daily`), reutilizando la misma sesión persistente en `.browser-session`.

---

## 2. Arquitectura y Archivos

| Archivo | Responsabilidad |
| :--- | :--- |
| `src/bugs-report.ts` | Entrypoint CLI (`npm run bugs`). Solicita o recibe la URL del Test Plan / HU, ejecuta la extracción, guarda `.md` y `.csv` en `output/bugs/` y sincroniza una copia en `OUTPUT_PATH` (si está configurado en `.env`). |
| `src/bugs-extractor.ts` | Motor de extracción contra Azure DevOps REST API 7.1. Resuelve suites, escenarios (`TestPoint`), relaciones de Work Items (`$expand=Relations`), corridas históricas del plan (`associatedBugs`), limpieza de HTML/imágenes (`stripHtmlAndImages`), último comentario de `Discussion` (solo si `Estado === "Listo"`) y escenarios huérfanos. |
| `src/bugs-report-generator.ts` | Genera el `.md` con la sección inicial de bugs activos y las 5 secciones ordenadas, además del `.csv` en UTF-8 con BOM (`\uFEFF`) para Excel. |
| `.agents/skills/Analisis-bugs/SKILL.md` | Skill de Antigravity que habilita el comando `/Analisis-bugs` para leer la Sección 4 (`Base Completa de Bugs`) y diligenciar automáticamente las Secciones 2 y 3 del `.md`. |

---

## 3. Estrategia de Extracción (Incluso con Test Plan 100% Exitoso)

Para garantizar que ningún Bug se pierda aunque los escenarios ya hayan pasado a `Passed` o los Bugs ya estén en `Listo`:

1. **Resolución de alcance:**
   * Si la URL incluye `suiteId` (y no es la suite raíz del plan), analiza esa Suite de HU y sus sub-suites descendientes.
   * Si la URL solo incluye `planId` (o apunta a la suite raíz), analiza **todas** las suites del Test Plan.
2. **Detección de Bugs por 2 vías complementarias:**
   * **Relaciones de Work Items (`$expand=Relations`):** consulta los links de cada Test Case y de cada HU en el alcance (conserva el vínculo permanentemente sin importar el estado final).
   * **Historial de ejecuciones (`/_apis/test/runs?planIds={planId}` + `detailsToInclude=WorkItems`):** inspecciona las corridas del plan y sus `associatedBugs`, validando tanto escenarios `Failed` como `Blocked`.
3. **Limpieza de descripción:**
   * Combina `Microsoft.VSTS.TCM.ReproSteps` y `System.Description`, elimina por completo etiquetas `<img>`, `<script>`, `<style>` y HTML residual, dejando **solo texto plano limpio**.
4. **Regla del campo `Solucionado`:**
   * **Únicamente si `Estado === "Listo"`** (sin importar mayúsculas): consulta `/_apis/wit/workItems/{bugId}/comments`, toma el **último comentario de `Discussion`**, limpia el texto y lo formatea como `Nombre del Autor: texto del comentario`.
   * Si el Bug está en cualquier otro estado (`Por hacer`, `En progreso`, `En Pruebas`, etc.), el campo **`Solucionado` queda vacío**.
5. **Escenarios Huérfanos:**
   * Detecta todo escenario que tenga (o haya tenido) un run en `Failed` o `Blocked` pero **no tenga ningún Bug asociado** ni por relación ni por corrida.

---

## 4. Estructura de los Archivos Generados

Por cada HU o URL compartida se generan dos archivos en `output/bugs/` (y copia opcional en `OUTPUT_PATH/<Carpeta HU>`):
* `Reporte_Bugs_<ID>_<Nombre>.md`
* `Reporte_Bugs_<ID>_<Nombre>.csv`

### 4.1. Estructura del Markdown (`.md`)

1. **Cabecera Ejecutiva:** Proyecto, Test Plan, Suite, URL consultada, fecha Colombia, total escenarios, total bugs *(Activos ≠ Listo vs. Listos)* y total huérfanos.
2. **Sección Inicial — `Bugs Activos / Pendientes (Estado diferente a Listo)`:**
   * Tabla rápida de seguimiento con los bugs que aún no están en `Listo`:
   * Columnas: `ID` | `Título` | `Estado` | `Escenarios Afectados (IDs)` | `Cant. Escenarios`
3. **Sección 1 — `Bugs por Caso (Escenarios Linkeados / Bloqueados / Fallidos)`:**
   * Tabla unificada compacta (`Bug` | `Estado` | `Escenarios Asociados`) con link directo al Bug en Azure y cada escenario con su ID, título, estado actual y HU.
4. **Sección 2 — `Bugs Funcionales y Bugs No Funcionales`** *(vacía por defecto; diligenciada por `/Analisis-bugs`)*:
   * Delimitada por `<!-- IA:SECCION_2_INICIO -->` y `<!-- IA:SECCION_2_FIN -->`.
   * Dos subtablas (`Bugs Funcionales` y `Bugs No Funcionales`) con columnas: `ID` | `Título`.
5. **Sección 3 — `Bugs por Módulos`** *(vacía por defecto; diligenciada por `/Analisis-bugs`)*:
   * Delimitada por `<!-- IA:SECCION_3_INICIO -->` y `<!-- IA:SECCION_3_FIN -->`.
   * Una subsección `### Módulo: <Nombre>` por módulo detectado con tabla: `ID` | `Título`.
6. **Sección 4 — `Base Completa de Bugs`:**
   * Columnas: `ID Bug` | `ID HU` | `Título` | `Descripción` *(solo texto sin imágenes)* | `Estado` | `Solucionado`.
7. **Sección 5 — `Escenarios Huérfanos (Failed o Blocked sin Bug asociado)`:**
   * Columnas: `ID Escenario` | `Título` | `Estado` | `ID HU`.

### 4.2. Estructura del CSV (`.csv`)
Codificado en **UTF-8 con BOM** para correcta visualización de tildes y `ñ` en Excel:
* Columnas exactas: `ID`, `ID HU`, `Titulo`, `Description`, `IDs Escenarios Afectados`, `Estado`, `Solucionado`.

---

## 5. Flujo de Uso y Comando IA `/Analisis-bugs`

### Paso 1: Generar el reporte `.md` y `.csv` desde consola
```bash
# Modo interactivo (te solicita la URL del Test Plan o Suite de HU)
npm run bugs

# Pasando la URL directamente
npm run bugs "https://dev.azure.com/interrapidisimo/PL%20-%20Portal%20Clientes/_testPlans/execute?planId=447107&suiteId=447124"
```

### Paso 2: Clasificar Funcionales/No Funcionales y Módulos con IA
En el chat del asistente IA, ejecuta:
```text
/Analisis-bugs
```
*(o indicando una HU específica, ej. `/Analisis-bugs HU 446986`)*.

El agente leerá la **Sección 4 (`Base Completa de Bugs`)**, clasificará cada Bug analizando su **Título** y **Descripción**, y diligenciará automáticamente las **Secciones 2 y 3** sin alterar las Secciones 1, 4 ni 5.
