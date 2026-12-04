# Módulo de Monitor de Ejecuciones Diarias (`npm run daily`)

> **Fuente única de verdad** sobre el funcionamiento, arquitectura, reglas de conteo, filtrado de estados y uso del módulo independiente de monitoreo diario de Test Cases ejecutados en Azure DevOps.

---

## 1. Propósito del Módulo

Consultar en consola cuántos Test Cases ha ejecutado un tester (o todo el equipo) durante un día específico a nivel de **proyecto completo** en Azure DevOps, midiendo el avance frente a una meta diaria configurable (`dailyGoal` en `testers.json`).

Funciona completamente **separado** del generador de formatos Word (`npm start`) y del extractor de bugs (`npm run bugs`), reutilizando la misma sesión persistente en `.browser-session`.

---

## 2. Arquitectura y Archivos

| Archivo | Responsabilidad |
| :--- | :--- |
| `src/daily-executions.ts` | Entrypoint CLI (`npm run daily`). Autentica con `.browser-session`, consulta las APIs REST 7.1 de Azure DevOps, filtra por fecha en Colombia (`America/Bogota`), aplica las reglas de depuración de estados y muestra el reporte individual o de equipo en consola. |
| `testers.json` | **Única fuente de configuración** para la meta diaria (`dailyGoal`) y la lista de integrantes del equipo para el reporte consolidado (`--all`). |
| `.env` / `.env.example` | Opcionalmente define `ADO_PROJECT_URL` (ejemplo: `https://dev.azure.com/{organizacion}/{proyecto}`). La meta diaria ya no se toma de `.env`, sino exclusivamente de `testers.json`. |

---

## 3. Endpoints de Azure DevOps Utilizados (API REST 7.1)

1. **Identificar el usuario autenticado de la sesión:**
   ```http
   GET https://dev.azure.com/{org}/_apis/connectionData
   ```
2. **Consultar las corridas (`Test Runs`) del día en todo el proyecto** *(paginado con `x-ms-continuationtoken`, límite máximo `$top=100` exigido por Azure)*:
   ```http
   GET https://dev.azure.com/{org}/{project}/_apis/test/runs?minLastUpdatedDate={minUtc}&maxLastUpdatedDate={maxUtc}&$top=100&api-version=7.1
   ```
3. **Extraer los resultados (`Test Results`) de cada corrida** *(incluyendo iteraciones para medir la duración por escenario, con respaldo en `detailsToInclude=None`)*:
   ```http
   GET https://dev.azure.com/{org}/{project}/_apis/test/Runs/{runId}/results?detailsToInclude=Iterations&$top=100&api-version=7.1
   ```

---

## 4. Configuración (`testers.json`)

```json
{
  "dailyGoal": 10,
  "testers": [
    "Nombre Completo Tester 1",
    "Nombre Completo Tester 2",
    "Nombre Completo Tester 3"
  ]
}
```

### Prioridad para la Meta Diaria (`dailyGoal`)
1. Flag explícito por consola `--meta <num>` *(solo para esa ejecución puntual)*.
2. `dailyGoal` configurado en `testers.json` *(fuente principal unificada)*.
3. Valor por defecto interno (`10`) si `testers.json` no existe o no define `dailyGoal`.

---

## 5. Reglas de Negocio y Conteo

### 5.1. Zona Horaria y Ventana del Día
* Todas las fechas y horas se evalúan en hora local de Colombia (**`America/Bogota`, UTC-5**), de `00:00:00` a `23:59:59`.
* La consulta al endpoint amplía ±3 horas en UTC y luego filtra estrictamente cada ejecución por su fecha real en Colombia (`completedDate || lastUpdatedDate || startedDate`).

### 5.2. Reglas de Conteo y Re-ejecuciones
* **Cuentan las re-ejecuciones válidas:** si el mismo `Test Case ID` se ejecuta 2 o más veces en estados finales (por ejemplo `Failed` y luego `Passed`, o dos veces `Passed`), cada ejecución suma hacia la meta diaria y se etiqueta en consola como `(repetida #2)`, `(repetida #3)`, etc.

### 5.3. Reglas de Filtrado de Estados Transitorios / Reemplazados (`filterSupersededExecutions`)
Aplicadas **por usuario y por día** (tanto en modo individual como en modo equipo `--all`):

1. **`Pending`:**
   * Si un mismo `Test Case ID` tiene una ejecución en `Pending` **y** además tiene cualquier otra ejecución en otro estado ese mismo día → se descarta el `Pending`.
   * Si solo existe en `Pending` → se conserva y se muestra normalmente.
2. **`Paused` e `InProgress`:**
   * Si el mismo `Test Case ID` tiene una **ejecución posterior** en otro estado (distinto a `Pending`) → se descarta el `Paused`/`InProgress` previo y se conserva la ejecución posterior.
   * Si no tiene ejecución posterior en otro estado → se conserva normalmente.
3. **`Blocked`:**
   * **Sin duplicados:** si un mismo `Test Case ID` se bloquea 2 o más veces en el día (sin cambiar luego a otro estado), **solo se conserva el último `Blocked`**.
   * **Reemplazado por ejecución posterior:** si después de estar `Blocked` tiene una ejecución posterior en otro estado (`Passed`, `Failed`, etc.), se descartan todos los `Blocked` previos y solo cuenta la ejecución posterior.

---

## 6. Modos de Salida y Comandos de Uso

### Modo Individual (detalle de escenarios + resumen)
Muestra la tabla cronológica (`#`, `Hora CO`, `Run ID`, `TC ID`, `Duración`, `Estado`, `Caso de Prueba`) y el bloque resumen de progreso (incluyendo menor, mayor y promedio de tiempo de ejecución).

```bash
# Tus ejecuciones de hoy (usuario de la sesión actual)
npm run daily

# Consultar otro tester pasando su nombre completo (sin importar tildes o mayúsculas)
npm run daily "Nombre Completo del Tester"

# Consultar una fecha específica (YYYY-MM-DD en hora local)
npm run daily 2026-01-15

# Combinar fecha y nombre de otro tester
npm run daily 2026-01-15 "Nombre Completo del Tester"

# Cambiar la meta diaria solo para esta consulta
npm run daily -- --meta 14 --usuario "Nombre Completo"
```

### Modo Equipo (`--all`, resumen ejecutivo sin tabla de escenarios)
Recorre cada integrante listado en `testers.json` y muestra únicamente su bloque resumen (`Total ejecuciones`, `Casos únicos vs. re-ejecuciones`, `Desglose por resultado`, **`Bugs reportados hoy`** a nivel de toda la organización, `Menor tiempo de ejecución`, `Mayor tiempo de ejecución`, `Promedio tiempo de ejecución`, `Progreso` y badge de cumplimiento) + consolidado final del equipo con total de ejecuciones y bugs reportados. *(Si `testers.json` está vacío, agrupa automáticamente a todos los testers que registraron ejecuciones ese día).*

```bash
# Reporte del equipo configurado en testers.json para hoy
npm run daily -- --all

# Reporte del equipo para una fecha específica
npm run daily -- --all 2026-01-15
```
