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
| **Conectores ›** | Submenú real: **IsyMCP** (estado del hub) y el switch **Modo Flow**. Gmail/Drive/GitHub se nombran como no disponibles. | Segundo panel; ver abajo. |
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

## Paleta: los tokens reales de muse.ai

Nada de colores inventados. Estos valores salen del CSS publicado por muse.ai
(`/_next/static/immutable/chunks/*.css`, tema `.dark`), no de estimaciones:

| Token de Muse | Valor | Uso aquí |
|---|---|---|
| `--bg-primary` (dark) | `#181819` | fondo de la app (referencia) |
| `--bg-secondary` (dark) | `#28292b` | panel de chat (referencia) |
| `--ai-gray-1100` | `#111112` | el gris más oscuro de la escala |
| `--fill-blur-thick` | `#383838cc` | **superficie de nuestros paneles** |
| `--blur-xl` | `24px` | `backdrop-filter` del panel |
| `--text-primary` (dark) | `#ffffff` | texto principal |
| `--text-secondary` (dark) | `#f2f7ff87` (`.53`) | muted base de Muse |
| `--ai-gray-dark-a650` | `#f1f7ff6e` | escalón intermedio |
| `--white-a200` | `rgba(255,255,255,.14)` | bordes |
| `--font-optimistic` | `"Optimistic", system-ui, sans-serif` | tipografía |

**El menú no es `#000`**: usa `--fill-blur-thick` con blur de 24 px, que es la
superficie que Muse emplea para sus propios diálogos y capas flotantes. Sobre el
fondo `#181819` compone un `#323232`.

**El texto secundario sube un escalón a `rgba(242,247,255,.7)`.** Muse usa
`.53` sobre `#181819` (≈2.8:1), aceptable para texto grande pero escaso para los
12,5 px de nuestras descripciones; con `.7` quedan 6,74:1 sobre el panel.
El texto principal da 12,82:1.

Único color fuera de la escala de grises: el rojo de error `#ff6b6b`.

## Conectores: IsyMCP y el switch Modo Flow

`Configuración → Conectores` de Muse es un marketplace **del lado de Meta**
(`platform.muse.ai`, submit-for-review): no hay ruta para un MCP propio. Lo que
sí acepta Muse es cualquier comando que un nodo pareado declare en
`client.register_capabilities` — verificado en vivo: 8 comandos aceptados,
`rejected_ids: []`. Por eso IsyMCP entra como **comandos del nodo**, igual que
el filesystem, y no como conector de la web app.

| Pieza | Qué hace |
|---|---|
| `daemon/lib/isymcp.js` | Puente MCP stdio: un hijo `isymcp-hub-mcp`, JSON-RPC por líneas, handshake `initialize` → `tools/list` → `tools/call`, timeout y cierre limpio. Cero dependencias. |
| `daemon/lib/commands.js` | Declara `isymcp.hub_discover`, `hub_describe`, `hub_execute`, `agentspipeline` con el mismo `schema()` que `files.read`. |
| `daemon/lib/security.js` | `connector.isymcp`: efecto `process`, pide aprobación por defecto, **sin** target de ruta (nombra un server/tool del hub, no un archivo). |
| panel `Conectores` | Fila de IsyMCP con punto de estado real y el switch. |

### Modo Flow (el switch)

El switch escribe **solo** por el daemon: `muse-flow:on` / `muse-flow:off` en
`main.js` → `FlowMode.enable(n, 'desktop', 'all', 'total')`. La página nunca
toca `flow.json`; solo pide y luego **pinta la respuesta del daemon**, así que
el knob no puede mentir. Si el broker falla, el switch se queda en OFF y el
chip dice el error.

Dos modos, y la diferencia es toda la seguridad:

| Modo | Qué auto-acepta |
|---|---|
| `granted` (el de antes) | `files.write`/`files.mkdir`, y `shell.exec` solo con scope `all`, **solo** donde ya hay grant. Nunca amplía un grant. |
| `total` (el switch) | `files.write`, `shell.exec` y `connector.isymcp` **aunque no haya grant**, dentro de `$HOME`. |

Lo que `total` **no** hace: no toca lo que ISySentinel niega por su cuenta.
`.ssh`, `.gnupg`, `.aws`, `.password-store`, el perfil de Muse, la papelera y
el directorio de autoridad siguen negados — el gate consulta al sentinel
*antes* de preguntar, así que Flow ni siquiera llega a verlos. Tampoco amplía
el workspace: todo tiene que resolver dentro de `$HOME`.

Cada acción cubierta sigue dejando recibos `EXECUTE`/`RETURN` con
`approval: "flow"` y sigue entrando al undo log, así que una escritura o un
comando auto-aceptado se puede revertir.

El switch se apaga solo: ventana por defecto de **2 h** (`SWITCH_MINUTES`),
tope duro de 8 h, y `muse-node flow off` lo apaga desde la terminal. Un
archivo malformado significa *off*.

### El switch recuerda su última posición

Al cerrar y reabrir Muse, el switch vuelve donde lo dejaste. Se guardan **dos
cosas distintas**, y separarlas es el diseño:

| Archivo | Qué es |
|---|---|
| `flow.json` | El switch **vivo**: scope + caducidad absoluta. Desaparece cuando vence, porque un switch vencido no es un estado. |
| `flow-preference.json` | La **intención**: "lo quiere encendido", con la ventana elegida y cuándo la eligió. Sobrevive al vencimiento a propósito. |

Los dos viven en el directorio de autoridad protegido: la página no alcanza
ninguno.

Límites, porque "recuerda mi aprobación" es justo donde estas cosas se
descontrolan:

- **Solo si es reciente.** Pasadas 12 h (`MAX_RESTORE_AGE_MS`) la preferencia
  se ignora *y se reescribe como apagada*, para que no reaparezca después.
  Rearmar poder total en una máquina que estuvo tres días cerrada no es
  recordar: es una sorpresa.
- **Siempre acotado.** Lo restaurado vuelve por `SWITCH_MINUTES`, no para
  siempre; el vencimiento normal sigue aplicando.
- **Un OFF explícito gana.** Apagar el switch también se recuerda, así que no
  resucita en el siguiente arranque.
- **Nunca regala tiempo.** Si Muse se reabre dentro de la ventana y el switch
  sigue vivo, no se toca: su caducidad no se empuja hacia adelante.

Cuando la ventana actual viene de una restauración, el panel lo dice
(`· recordado`) en vez de insinuar que acabas de pulsarlo.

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
