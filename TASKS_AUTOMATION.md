# Módulo de Automatización de Tareas Diarias (`npm run tasks`)

> **Fuente única de verdad** sobre el funcionamiento, arquitectura, reglas de negocio y uso del módulo independiente de gestión de tareas diarias (`Task` y `Task Adicionales`) en Azure DevOps.

---

## 1. Propósito del Módulo

Automatizar la gestión diaria de tus tareas asignadas en Azure DevOps (`Task` y `Task Adicionales`) respetando las reglas de tiempos (8 horas diarias), estados, orden de modificación de campos y documentación de evidencias al cierre del turno (bugs reportados/abiertos con pantallazo + escenarios ejecutados en el día).

El módulo funciona completamente **separado** del generador de formatos Word (`npm start`), del monitor de ejecuciones (`npm run daily`) y del extractor de bugs (`npm run bugs`).

---

## 2. Arquitectura y Archivos

| Archivo | Responsabilidad |
| :--- | :--- |
| `tasks-config.json` | Configuración centralizada: organización, proyecto base, `queryAcrossProjects`, tipos de tarea, tester por defecto, meta diaria de horas (`8`), hora de corte (`16:40`), actividad objetivo (`Testing`) y nombres exactos de estados. |
| `src/tasks-monitor.ts` | Entrypoint CLI (`npm run tasks`). Gestiona sesión **headless-first**, ejecuta la query WIQL, calcula distribución de 8h, evalúa la hora de Colombia (`< 16:40` vs `>= 16:40`) y coordina los cambios en orden estricto. |
| `src/tasks-evidence.ts` | Recolector de evidencias para el cierre: consulta bugs creados por el usuario (del día y abiertos de cualquier fecha), genera alertas en consola para `En Pruebas`, captura pantallazos temporales en `.temp/tasks-screenshots/<fecha>/`, consulta escenarios ejecutados del día (misma lógica de `daily-executions.ts`), sube adjuntos y publica comentarios en `Discussion`. |

---

## 3. Autenticación Silenciosa (Headless-First)

1. Reutiliza la sesión corporativa almacenada en `.browser-session` mediante Chromium en **modo headless** (sin abrir ninguna ventana ni pestaña visible).
2. Si las cookies necesitan refresco, realiza una navegación invisible antes de consultar la API.
3. **Solo si la sesión expiró o Microsoft solicita login/MFA**, abre automáticamente la ventana del navegador para iniciar sesión manualmente y guarda la nueva sesión.

---

## 4. Configuración (`tasks-config.json`)

```json
{
  "orgUrl": "https://dev.azure.com/interrapidisimo",
  "defaultProject": "PL - Portal Clientes",
  "queryAcrossProjects": true,
  "workItemTypes": ["Task Adicionales", "Task"],
  "tester": "Marlon Brandon Florez Giraldo",
  "dailyHours": 8,
  "closeCutoff": "16:40",
  "targetActivity": "Testing",
  "todoState": "Por hacer",
  "inProgressState": "En progreso",
  "doneState": "Listo",
  "maxDisplay": 30
}
```

---

## 5. Reglas de Negocio

### 5.1. Consulta de Tareas del Día (WIQL)
Equivalente exacto a la query de Azure Boards con **Query across projects** activado:
* `Assigned To = @Me` *(o el nombre del tester configurado en `tasks-config.json` / pasado por consola)*
* `Work Item Type IN ('Task Adicionales', 'Task')`
* Filtrado de la jornada: se toman las tareas cuya fecha **`Start Date`** corresponde al día evaluado en hora local de Colombia (`America/Bogota`, UTC-5).

### 5.2. Distribución Automática de 8 Horas Diarias
Sin importar cuántas tareas tengas para hoy (`N`), el sistema distribuye las horas para que la suma sea **siempre exactamente 8h**:
* 1 tarea → `8h`
* 2 tareas → `4h + 4h = 8h`
* 3 tareas → `3h + 3h + 2h = 8h`
* 4 tareas → `2h + 2h + 2h + 2h = 8h`
* 5 tareas → `2h + 2h + 2h + 1h + 1h = 8h`

### 5.3. Flujo de Apertura — Antes de las `16:40` (4:40 PM CO)
Valida el estado y aplica cambios únicamente si algún campo difiere, respetando el **orden estricto** (el cambio de estado siempre va al final para evitar bloqueo de campos):

1. **`Activity`** → `Testing`
2. **`Original Estimate`** → horas asignadas según la distribución de 8h
3. **`Remaining`** → igual a `Original Estimate`
4. **`State`** → `En progreso` **únicamente si está en `Por hacer`** *(si ya está en `En progreso`, solo valida/corrige los pasos 1 a 3; si ya está en `Listo`, se omite)*.

### 5.4. Flujo de Cierre — Desde las `16:40` (4:40 PM CO) en adelante

#### Reglas de Evidencias (Bugs y Escenarios)
1. **Bugs creados hoy o pasados a estado `Listo` hoy (`dateStr`):**
   * Incluye todo Bug creado por el usuario hoy **y también** cualquier Bug creado en días anteriores que haya cambiado de estado a **`Listo`** hoy — validado de forma liviana y exacta mediante el campo nativo **`Microsoft.VSTS.Common.StateChangeDate`** (sin llamadas adicionales de historial y sin falsos positivos si solo se editó un comentario).
   * Se toma `ID`, `Título`, `Estado actual`, `Start Date` (fecha y hora de creación) y un **pantallazo temporal** del Bug en Azure (`1440×900` headless).
   * Si el Bug está en estado **`Listo`**, se incluye también su **`Finish Date`** (fecha y hora de solución).
   * Si no está en `Listo`, se indica explícitamente *`Aún no se soluciona`*.
   * **1 Bug = 1 comentario individual en `Discussion`** (ej. 8 bugs = 8 comentarios).
2. **Bugs creados por el usuario en cualquier fecha anterior que NO estén en `Listo`:**
   * Si están en `Por hacer`, `En progreso`, etc. → generan su comentario individual indicando estado, `Start Date`, que *aún no se soluciona* y su pantallazo.
   * Si están en **`En Pruebas`** → **NO** generan comentario; muestran únicamente una **alerta destacada en consola** con ID, título y enlace para avisarte que tienes un bug pendiente por validar/cerrar.
3. **Progress Report (`Test Plan + Configuration`):**
   * Desde los escenarios ejecutados en el día se detectan automáticamente todas las combinaciones únicas de **Test Plan** y **Configuration** (ej. `QA`, `Apitesting`). Si en el día se ejecutaron escenarios en 2 o más Test Plans/Configuraciones distintas, se toma un pantallazo para cada combinación.
   * Playwright headless navega a `/_testManagement/analytics/progressreport`, aplica únicamente los filtros de **Test Plan** y **Configuration**, espera a que rendericen las gráficas (`Summary`, `Outcome trend`, `Details`) y guarda el pantallazo temporal (`progress_report_<planId>_<config>.png`).
   * Cada Progress Report se publica como un comentario individual en `Discussion` con su imagen incrustada y se elimina automáticamente al confirmar el cierre.
4. **Último comentario en `Discussion` (Escenarios ejecutados hoy):**
   * Reutiliza la lógica de `Daily Executions` (excluyendo `Pending` cuando el mismo escenario ya tiene otro estado en el día).
   * Agrega un último comentario listando los escenarios ejecutados hoy, sus estados y una breve descripción de la ejecución.
5. **Replicación en todas las tareas del día:**
   * Todos los comentarios generados (`N` bugs + `M` progress reports + `1` resumen de escenarios) se publican en **todas** las tareas activas del día.

#### Cierre en 2 Etapas (Con Validación Manual y Limpieza de Temporales)
Al ejecutar en modo real (`--apply`) desde las `16:40`:

* **Resumen limpio en consola:** muestra únicamente cantidad de escenarios ejecutados, cantidad de bugs incluidos, cantidad de comentarios por tarea y alertas de `En Pruebas`.
* **Etapa 1 — Pre-cierre (SIN cambiar estado aún):**
  * Publica todos los comentarios (con sus pantallazos adjuntos) en todas las tareas activas del día.
  * Guarda los campos previos al cierre (pasos 1 a 3): `Activity = Testing`, `Original Estimate`, `Remaining = 0`, `Completed = Original Estimate`.
  * Imprime en consola la lista de tareas actualizadas con su **enlace directo a Azure DevOps** para que puedas entrar, validar los comentarios y agregar cualquier detalle manual si lo necesitas.
* **Etapa 2 — Confirmación de cierre a `Listo` y limpieza:**
  * Solicita confirmación explícita en consola: `¿Confirmas cambiar el estado de estas N tarea(s) a "Listo" y eliminar los pantallazos temporales? (s/N)`.
  * **Si confirmas (`s`):** cambia únicamente `State → Listo` (paso 4, siempre al final) y **elimina automáticamente la carpeta temporal de pantallazos** (`.temp/tasks-screenshots/<fecha>/`).
  * **Si cancelas (`n`):** las tareas permanecen en `En progreso` con los comentarios y horas ya guardados para que las revises y cierres manualmente cuando gustes.

---

## 6. Comandos de Uso

> **Modo seguro por defecto:** `npm run tasks` siempre corre en **simulación (`dry-run`)** sin modificar Azure DevOps. Para aplicar cambios reales se debe agregar `--apply`.

```bash
# Simulación del día actual (hora actual de Colombia, NO modifica Azure)
npm run tasks

# Simular otro tester pasando el nombre completo
npm run tasks "Nombre Completo del Tester"

# Simular una fecha o una hora específica (ej. probar apertura o cierre sin modificar Azure)
npm run tasks -- --fecha 2026-12-03 --hora 09:00
npm run tasks -- --hora 17:00

# Ejecutar cambios REALES en Azure DevOps (antes de 16:40 abre a En progreso; desde 16:40 ejecuta cierre en 2 etapas)
npm run tasks -- --apply
```
