# Automatización de Diligenciamiento de Formato de Pruebas (GTE-ASF-R-01) desde Azure Test Plans

## 1. Visión General del Proyecto
Este proyecto automatiza la generación y diligenciamiento de los informes oficiales de resultados de pruebas (**GTE-ASF-R-01 Resultado de Pruebas V7**) de Inter Rapidísimo S.A. a partir de las suites de prueba de cada Historia de Usuario en **Azure DevOps (Test Plans)**.

---

## 2. Flujo de Navegación Validado por Playwright

El flujo de interacción exacto con Azure DevOps opera así:

1. **Apertura de la Suite:**
   * El usuario ingresa la URL directa de la suite de la HU en la vista **Execute** (ejemplo: `https://dev.azure.com/interrapidisimo/{Proyecto}/_testPlans/execute?planId=123456&suiteId=789012`).
   * Se inicia el navegador con sesión persistente (`.browser-session`).
2. **Lectura de la HU y Casos:**
   * Se extrae el nombre e ID de la HU desde la cabecera.
   * Se listan todos los Casos de Prueba (Test Points) de la tabla central.
3. **Apertura del Test Run (Ventana Popup):**
   * Para cada caso, se realiza doble clic sobre la fila.
   * Se abre el panel lateral `dialog` (`execution history`).
   * Se hace clic en el estado o corrida (`Passed` / `Failed`).
   * **Azure DevOps abre la ejecución en una ventana emergente (popup / nueva pestaña).**
4. **Extracción de Evidencias en la Pestaña `Attachments`:**
   * En la ventana emergente de la corrida, se hace clic en la pestaña **`Attachments`**.
   * Se descargan directamente todas las capturas de pantalla registradas (`Screenshot_....png`).
   * Se cierra la ventana emergente de la corrida.
   * Se cierra el diálogo lateral con `Escape` y se pasa al siguiente caso.
5. **Diligenciamiento del Informe Word:**
   * Se clonan dinámicamente las tablas institucionales por cada escenario.
   * Se insertan las capturas redimensionadas en el recuadro `Ejecución HU`.
   * Se calculan los totales y se exporta el informe oficial en `./output/`.

---

## 3. Instrucciones de Uso

Para ejecutar el flujo automatizado:

```bash
npm start
```
O pasando la URL como argumento:
```bash
npm start "https://dev.azure.com/interrapidisimo/{Proyecto}/_testPlans/execute?planId=123456&suiteId=789012"
```

### Modos de extracción

* **API REST (por defecto):** el inicio de sesión sigue siendo manual y se guarda en `.browser-session`. Con esa misma sesión se consultan las APIs oficiales de Azure DevOps (`testplan` / `test`) para obtener la HU, los casos, el último resultado y **descargar los adjuntos (evidencias)** directamente, sin clics en la interfaz. Implementado en `src/azure-api-extractor.ts`.
* **Evidencias en PDF:** si el adjunto es un PDF (o un ZIP que lo contiene), cada página se convierte en imagen PNG completa (`src/pdf-renderer.ts`, con `pdfjs-dist`) y se inserta en el Word como una evidencia más. Las páginas totalmente en blanco se omiten.
* **Interfaz web (respaldo):** si la API falla, se ejecuta automáticamente el flujo anterior con Playwright (`src/azure-extractor.ts`). Para forzarlo:
```bash
npm start -- "<URL de la suite>" --ui
```

---

## 4. Almacenamiento Centralizado en Google Drive

Los formatos generados se organizan automáticamente en subcarpetas por Historia de Usuario (HU).

1. **Configuración de ruta compartida:**
   Crea o edita el archivo `.env` en la raíz del proyecto (puedes tomar como referencia `.env.example`):
   ```env
   OUTPUT_PATH="G:\Mi unidad\AutoFormatoCertificacion-v1.2"
   ```
   * Si la ruta está disponible, guardará directamente en esa unidad compartida.
   * Si la unidad de Google Drive no está montada o la ruta no existe, el sistema guardará automáticamente en `./output` local como respaldo seguro sin detener el flujo.
   * **Organización automática por HU:** Si ya existe una carpeta para la HU (por ejemplo `"Estabilizacion 7"` o `"406158 - ..."`), guarda el documento Word dentro de ella. Si no existe, crea automáticamente la subcarpeta para esa HU.

---

## 5. Monitor Independiente de Ejecuciones Diarias (`npm run daily`)

Permite consultar en consola cuántos Test Cases has ejecutado en el día en todo el proyecto (**PL - Portal Clientes** por defecto), reutilizando la misma sesión guardada en `.browser-session` y sin ejecutar el generador de formatos Word.

* **Cuenta cada ejecución individual** realizada en el día hacia la meta diaria (configurable de forma centralizada en `testers.json` con `dailyGoal`), incluyendo si un mismo Test Case se ejecutó 2 o más veces (`(repetida #2)`, etc.).

### Comandos disponibles

```bash
# Consultar tus ejecuciones de hoy en PL - Portal Clientes (usa la meta de testers.json)
npm run daily

# Consultar las ejecuciones de otro tester pasando su nombre completo (o parcial/correo)
npm run daily "Nombre Completo del Tester"

# Consultar una fecha específica (formato YYYY-MM-DD en hora de Colombia)
npm run daily 2026-11-12

# Combinar fecha y nombre de otro tester
npm run daily 2026-11-12 "Nombre Completo del Tester"

# Consultar el reporte resumido de todo el equipo configurado en testers.json (sin tabla de escenarios)
npm run daily -- --all

# Consultar el reporte del equipo en una fecha específica
npm run daily -- --all 2026-11-12

# Cambiar la meta diaria o filtrar con flag explícito
npm run daily -- --meta 14 --usuario "Nombre Completo"
```

### Configuración de la meta diaria y del equipo (`testers.json`)
El archivo `testers.json` en la raíz del proyecto es la **única fuente de configuración** para la meta diaria (`dailyGoal`) —tanto para el reporte individual como para el reporte de equipo— y para la lista de integrantes de `npm run daily -- --all`:

```json
{
  "dailyGoal": 10,
  "testers": [
    "Marlon Brandon Florez Giraldo",
    "Nombre Completo Tester 2",
    "Nombre Completo Tester 3"
  ]
}
```
* Al ejecutar `npm run daily -- --all`, el sistema mostrará únicamente el bloque resumen de cada persona de la lista (cantidad ejecutada, únicos vs. repetidas, desglose por estado y barra de progreso) sin imprimir los escenarios individuales.
* Si `testers.json` se deja con `"testers": []` vacío, `--all` agrupará automáticamente a todas las personas que hayan registrado ejecuciones en el proyecto ese día.

---

## 6. Extractor de Bugs y Novedades (`npm run bugs`) + Análisis IA (`/Analisis-bugs`)

Módulo independiente (reutiliza `.browser-session`) que recibe la URL de un Test Plan o de una Suite de HU y genera automáticamente un reporte en **Markdown (`.md`)** y la base completa en **CSV (`.csv`)** en `output/bugs/` (con copia automática en `OUTPUT_PATH` si está configurado).

### Ejecución en consola

```bash
# Modo interactivo (te pedirá pegar la URL del Test Plan o Suite de HU)
npm run bugs

# Pasando la URL directamente
npm run bugs "https://dev.azure.com/interrapidisimo/PL%20-%20Portal%20Clientes/_testPlans/execute?planId=123456&suiteId=789012"
```

### Estructura del reporte generado
* **Markdown (`Reporte_Bugs_<ID>_<Nombre>.md`):**
  * **Bugs Activos / Pendientes (al inicio):** tabla rápida (`ID`, `Título`, `Estado`, `Escenarios Afectados (IDs)` y `Cant. Escenarios`) con los bugs que se encuentran en estados diferentes a `Listo`.
  1. **Sección 1 — Bugs por Caso:** tabla unificada y compacta con cada Bug (`ID`, `Título`, `Estado`) y sus escenarios linkeados / bloqueados / fallidos asociados.
  2. **Sección 2 — Bugs Funcionales y No Funcionales:** vacía por defecto; se diligencia automáticamente con `/Analisis-bugs`.
  3. **Sección 3 — Bugs por Módulos:** vacía por defecto; se diligencia automáticamente con `/Analisis-bugs`.
  4. **Sección 4 — Base Completa de Bugs:** `ID Bug`, `ID HU`, `Título`, `Descripción` (solo texto limpio sin imágenes), `Estado` y `Solucionado` (si el estado es `Listo`, trae el último comentario de Discussion con el nombre de quien lo escribió; de lo contrario queda vacío).
  5. **Sección 5 — Escenarios Huérfanos:** escenarios en estado `Failed` o `Blocked` sin ningún Bug asociado.
* **CSV (`Reporte_Bugs_<ID>_<Nombre>.csv`):** base tabular (UTF-8 con BOM para Excel) con `ID`, `ID HU`, `Titulo`, `Description`, `IDs Escenarios Afectados`, `Estado` y `Solucionado`.

### Análisis automático con IA (`/Analisis-bugs`)
Una vez generados uno o varios `.md` en `output/bugs/`, ejecuta el comando `/Analisis-bugs` en el asistente IA (definido en `.agents/skills/Analisis-bugs/SKILL.md`). El agente leerá la **Sección 4** (título y descripción) y diligenciará automáticamente las tablas de **Sección 2** (Funcionales vs. No Funcionales) y **Sección 3** (Bugs por Módulos).
