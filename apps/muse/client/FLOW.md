# Flow — un solo pill en el compositor (lAInux)

Capa opcional sobre la app oficial de Muse, no un fork: la GUI es la web
app de Meta corriendo en el shell Electron (`muse-desktop`); todo lo de
esta carpeta vive en el shell o en el daemon, y sobrevive a los updates de
Meta porque no toca el código de la web app.

## Un solo botón, no dos

Antes había dos pills en la fila del compositor (`⚡ Flow` + el del clip)
que se pisaban entre sí y no pegaban con Muse. Ahora hay **un solo pill**,
el del clip, y **todo** vive dentro de su menú:

```
[📎˅]  ← único control nuestro en la fila
```

| Menú del pill | Qué hace | Cómo |
|---|---|---|
| **Añadir archivo adjunto** | Abre el picker de archivos de GNOME (igual que el "＋" original). | Hace `click()` en el `<input type=file>` oculto de la página. |
| **Añadir carpeta** | Elige una carpeta; **todos** sus archivos (con subcarpetas) se adjuntan. | `<input type=file webkitdirectory multiple>` propio → entrega los archivos al input de la página vía `DataTransfer`. |
| **Pegar desde el portapapeles** | La imagen que copiaste se adjunta sin guardarla antes. | `navigator.clipboard.read()` → cualquier `image/*` va al input de la página. |
| **Conectores ›** | Submenú honesto: *próximamente* (Gmail, Drive, GitHub). | Segundo panel; deshabilitado. |
| **Rutinas Flow ›** | Submenú con las rutinas de un toque + **Editar rutinas…** | Segundo panel; ver abajo. |

- Cada `›` abre un **segundo panel al lado** del primero, con flecha `‹` para
  volver y `×` para cerrar todo. `Esc` cierra, clic fuera cierra, `↓`/`↑`
  navegan.
- **Nunca se remueve el "＋" original**: React es dueño del nodo. Se oculta con
  `display:none !important` + `aria-hidden` + `tabindex=-1`, y el pill ocupa su
  misma posición para que el layout no se mueva.
- **Si la página no tiene "＋"** (layout nuevo), el pill entra como primer
  control de la fila, antes del micrófono. Flow nunca desaparece.
- **Toda la subida pasa por el canal de Meta**: las opciones de carpeta y
  portapapeles solo entregan `File`s al input oculto (`input.files =
  DataTransfer; dispatch change`). React los procesa como si los hubieras
  elegido a mano.
- **Detección por `aria-label`** en varios idiomas (`Adjuntar archivo`,
  `Attach file`, `Anexar`, `Subir`, `Upload`, `Pièce jointe`, `Datei
  hinzufügen`, `Allega`, `附件`, `添加`). Nunca se adivina por la forma del SVG.

## Paleta: negros y grises de Muse

Sin acento de color. Los tokens son los del compositor de muse.ai:

| Uso | Color |
|---|---|
| Fondo de panel | `#121218` |
| Hover / superficie | `#1c1c24`, `#1e1e26` |
| Bordes | `#26262e`, `#2c2c36` |
| Texto | `#f2f2f5` |
| Texto secundario | `#9a9aa5` |
| Foco | `rgba(255,255,255,.55)` |
| Error (único color) | `#ff6b6b` |

El botón "primario" es **blanco** (`#f2f2f5` sobre `#0b0b0f`), no verde. El
chip de "Flow corriendo" tiene borde izquierdo blanco; solo cambia a rojo
desaturado cuando hay error.

## Rutinas: datos, no código

Las rutinas **ya no están hardcodeadas en el repo**. La fuente de verdad es
`~/.config/muse-desktop/flows.json` (el mismo perfil que `broker.json`) y
`client/flows.json` es solo la **plantilla de primera ejecución**: si el
archivo del perfil no existe, el shell lo copia al arrancar (`FlowStore.ensure()`).

### Editar desde la GUI

`Rutinas Flow ›` → **Editar rutinas…**:

- Lista de rutinas con **editar** (lápiz) y **eliminar** (papelera).
- **Nueva rutina** abre el formulario: nombre, monograma (opcional), descripción,
  prompt y casilla "necesita turno".
- Guardar escribe en el perfil a través del broker, con validación previa y
  escritura atómica. Si falta el nombre o el prompt, el error se muestra en el
  propio formulario y no se toca el archivo.
- El monograma se deriva del nombre si lo dejas vacío; el `id` se genera del
  nombre (`Checar disco` → `checar-disco`).

### Editar desde la terminal (para Muse o para ti)

```bash
M="$HOME/Development/ISyCo Git/lAInux.flow/apps/muse/daemon/bin/muse-node"

"$M" flow routines list                 # rutinas actuales + archivo y fuente
"$M" flow routines path                 # ruta exacta del flows.json del perfil
"$M" flow routines set ~/nuevas.json    # reemplaza la lista (valida y escribe atómico)
"$M" flow routines reset                # vuelve a la plantilla del repo
```

`set` toma un JSON con la misma forma que la plantilla:

```json
{ "routines": [
  { "id": "limpiar-disco", "monogram": "LD", "title": "Limpiar disco",
    "description": "Qué está comiendo espacio en /",
    "prompt": "Revisa con du qué carpetas comen más espacio y dime qué se puede borrar sin riesgo.",
    "needsTurn": true }
] }
```

- `id` único; `needsTurn: true` añade al prompt la línea del turno y muestra la
  etiqueta `turno` en el submenú.
- Un archivo inválido se rechaza sin tocar el bueno, y la GUI cae a la plantilla
  con un aviso en consola (nunca deja la lista vacía por un JSON roto).

## Estados

- **Idle**: el menú muestra `Turno: apagado · Flow daemon: apagado` dentro del
  submenú de rutinas (solo lectura: el picker jamás enciende flow.json/turn.json).
- **Corriendo**: chip sobre el cuadro de texto (`Flow corriendo: …`) con
  **Parar** (pulsa el botón Detener de la página) y `×`. El submenú marca la
  rutina en curso.
- **Terminado**: el chip cambia a `Flow terminado` con **Deshacer**, que manda
  al chat la petición de deshacer con el undo log (`muse-node undo list` /
  `muse-node undo <seq>`).
- **Error**: el chip lo dice en rojo desaturado y no rompe nada.
- Diagnóstico: `window.__museFlow.status()` en DevTools devuelve `attached`,
  `composerFound`, `running`, `routines`, `routinesSource`, `pane`,
  `menuButton`, `pageAttachHidden`.

## Cómo funciona por dentro

- `main.js` crea el `FlowStore` del perfil, expone `muse-flow:list` y
  `muse-flow:save` por IPC, y ejecuta `flow-inject.js` en la página en cada
  `did-finish-load` / `did-navigate-in-page`. El script se protege contra
  doble instalación.
- `flow-preload.js` es el único puente: `contextBridge` expone `list` y `save`.
  La página de Meta no ve Node, ni el broker de credenciales, ni el filesystem.
- `flow-store.js` valida con `validateFlows()` y escribe con `tmp + rename` en
  modo `0600`. Lo comparten el shell y el daemon (misma validación en los dos).
- `flow-inject.js` no usa `innerHTML` con datos: los títulos y descripciones se
  pintan con `textContent`. El único `innerHTML` es de iconos SVG propios y de
  la línea de estado (construida en el propio archivo).
- Una rutina **nunca** amplía un grant ni toca `flow.json`/`turn.json`.
- Escribe en el compositor con el setter nativo + evento `input` (para que React
  lo note) y envía con el botón Enviar de la página (o Enter si no lo encuentra).

## Archivos

| Archivo | Qué es |
|---|---|
| `client/flows.json` | Plantilla de rutinas de primera ejecución. |
| `client/flow-store.js` | Almacén del perfil: `load`/`ensure`/`save`/`upsert`/`remove`/`reset`. |
| `client/flow-inject.js` | UI inyectada: pill único, menú + submenús, editor de rutinas, chip de estado. Exporta las funciones puras para los tests. |
| `client/flow-preload.js` | Puente mínimo `contextBridge` (`list`, `save`). |
| `client/main.js` | `FlowStore`, handlers IPC, inyección al navegar, `approval.ask`. |
| `client/approval-dialog.html` / `.js` / `approval-preload.js` | Diálogo de aprobación (solo ratón). |
| `daemon/lib/approval-desktop.js` | Canal de escritorio con fallback a zenity. |
| `client/test/*.test.js` | Tests del menú/editor/store y del diálogo. |

## Verificación

```bash
node --check apps/muse/client/*.js apps/muse/daemon/lib/approval-desktop.js
node --test apps/muse/client/test/*.test.js   # 28 tests
cd apps/muse/daemon && npm test               # 102 tests
```

## Pendiente de verificar en vivo (con la GUI ya aplicada)

- Que el pill se adjunte donde estaba el "＋" en el DOM real de muse.ai
  (`window.__museFlow.status()` → `attached`, `menuButton`, `pageAttachHidden`).
- El clic real en Permitir/Rechazar del diálogo de aprobación.
- Que "Pegar desde el portapapeles" funcione con foco real del documento
  (la API lo exige; sin foco falla con chip de error, no rompe nada).
