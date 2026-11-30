---
name: Analisis-bugs
description: >-
  Analiza los reportes Markdown de Bugs generados en output/bugs/ (leyendo el título y descripción
  de la Sección 2) y diligencia automáticamente la Sección 4 (Bugs Funcionales y No Funcionales)
  y la Sección 5 (Bugs por Módulos). Se activa cuando el usuario ejecuta /Analisis-bugs o pide
  analizar/clasificar los bugs de un reporte .md.
---

# Skill: `/Analisis-bugs` — Clasificación IA de Reportes de Bugs

## Objetivo
Leer la **Sección 2 (`## 2. Base Completa de Bugs`)** de uno o varios reportes Markdown (`Reporte_Bugs_*.md`) generados por `npm run bugs`, analizar el **Título** y la **Descripción** de cada Bug, y diligenciar automáticamente:
1. **Sección 4 (`## 4. Bugs Funcionales y Bugs No Funcionales`)**
2. **Sección 5 (`## 5. Bugs por Módulos`)**

---

## Procedimiento Obligatorio

### Paso 1: Ubicar los archivos `.md` a analizar
1. Si el usuario mencionó o tiene abierto un archivo específico `Reporte_Bugs_*.md`, trabaja sobre ese archivo.
2. Si el usuario no especificó un archivo puntual, busca todos los archivos `.md` dentro de `output/bugs/` en la raíz del workspace (`c:\Auto Portal\01\output\bugs\`).
3. Procesa todos los reportes encontrados que aún tengan las secciones 4 o 5 pendientes (o todos los indicados por el usuario).

### Paso 2: Leer únicamente los Bugs de la Sección 2
1. Lee la tabla de **`## 2. Base Completa de Bugs`** del archivo `.md`.
2. Extrae para cada fila:
   - `ID Bug` (conservar el ID exacto o el link `[ID](url)` tal como aparece)
   - `ID HU`
   - `Título`
   - `Descripción`
3. **Regla estricta:** NO inventes ni omitas ningún Bug. Cada Bug listado en la Sección 2 debe aparecer **exactamente una vez** en la Sección 4 (o en Funcionales o en No Funcionales) y **exactamente una vez** en la Sección 5 (bajo el módulo correspondiente).

### Paso 3: Criterios de clasificación para la Sección 4
Clasifica cada Bug analizando su **Título** y **Descripción**:
- **Bugs Funcionales:** Errores en reglas de negocio, validaciones de campos/fechas/datos, flujos operativos, cálculos, filtros que devuelven datos incorrectos, persistencia, estados, integraciones/APIs, permisos funcionales, generación de documentos/guías, mensajes de error de lógica de negocio o funcionalidades rotas/incompletas.
- **Bugs No Funcionales:** Problemas visuales/UI/UX (alineación, estilos CSS, textos cortados, responsive, íconos, colores), rendimiento/lentitud/timeouts, usabilidad/accesibilidad, compatibilidad entre navegadores, seguridad técnica o configuración de infraestructura sin falla de regla de negocio.

Reemplaza el contenido entre `<!-- IA:SECCION_4_INICIO -->` y `<!-- IA:SECCION_4_FIN -->` usando exactamente este formato de 2 columnas (`ID`, `Título`):

```markdown
<!-- IA:SECCION_4_INICIO -->
### Bugs Funcionales

| ID | Título |
| :--- | :--- |
| 123456 | Título exacto del bug funcional |

### Bugs No Funcionales

| ID | Título |
| :--- | :--- |
| 123457 | Título exacto del bug no funcional |
<!-- IA:SECCION_4_FIN -->
```
*(Si alguna de las dos subtablas no tiene bugs, deja una única fila `| - | Sin bugs clasificados en esta categoría |`).*

### Paso 4: Criterios de agrupación para la Sección 5 (Bugs por Módulos)
1. Analiza el **Título** y la **Descripción** de cada Bug (apoyándote también en el nombre de la HU del encabezado del reporte si da contexto) para identificar a qué **módulo o funcionalidad** del sistema pertenece cada Bug (por ejemplo: *Autenticación / Sesión*, *Búsqueda y Consulta de Guías*, *Creación de Envíos*, *Filtros y Fechas*, *Homologación de Estados*, *Reportes / Exportación*, *Interfaz General / UI*, etc.).
2. Agrupa los Bugs bajo nombres de módulos claros, consistentes y en español (evita crear un módulo distinto por cada bug si pertenecen al mismo componente).
3. Reemplaza el contenido entre `<!-- IA:SECCION_5_INICIO -->` y `<!-- IA:SECCION_5_FIN -->` creando una subsección `### Módulo: <Nombre del Módulo>` con una tabla de 2 columnas (`ID`, `Título`) por cada módulo:

```markdown
<!-- IA:SECCION_5_INICIO -->
### Módulo: Búsqueda de Guías

| ID | Título |
| :--- | :--- |
| 123456 | Título exacto del bug |

### Módulo: Filtros y Fechas

| ID | Título |
| :--- | :--- |
| 123457 | Título exacto del bug |
<!-- IA:SECCION_5_FIN -->
```

### Paso 5: Preservar integridad y reportar resultado
1. **NO modifiques** las Secciones 1, 2 ni 3 del archivo `.md`.
2. Si el archivo `.env` tiene configurado `OUTPUT_PATH` y existe una copia del mismo archivo `.md` en la subcarpeta correspondiente de la HU, informa al usuario o actualiza también esa copia si es accesible.
3. Al finalizar, entrega al usuario un resumen breve con:
   - Archivo(s) `.md` actualizados (con enlace clickable).
   - Total de bugs analizados: cuántos **Funcionales** y cuántos **No Funcionales**.
   - Lista de **Módulos** detectados con la cantidad de bugs en cada uno.
