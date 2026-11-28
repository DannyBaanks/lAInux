# Flow — botón de rutinas + diálogo de aprobación (lAInux)

Capa opcional sobre la app oficial de Muse, no un fork: la GUI es la web
app de Meta corriendo en el shell Electron (`muse-desktop`); todo lo de
esta carpeta vive en el shell o en el daemon, y sobrevive a los updates de
Meta porque no toca el código de la web app.

## Qué es el botón Flow

Un botón `⚡ Flow` junto al micrófono, en la caja de texto. Al tocarlo abre
un picker con rutinas de un toque. Cada rutina es un prompt que se escribe
en el cuadro de texto y se envía con el botón de Enviar de la propia
página: todo lo que hace la rutina pasa por el chat, así que las
aprobaciones, los recibos y el undo log aplican exactamente igual que si
Danny hubiera escrito el prompt a mano.

Rutinas built-in (`flows.json`):

| Rutina | Qué hace |
|---|---|
| **Revisar CI** | Revisa el CI de ISyCode (main y PRs) y dice qué está en rojo, en qué job y si es flake o fallo real. No re-ejecuta nada sin preguntar. |
| **Resumir Gmail** | El resumen diario ahora mismo: fallos de CI, pagos y suscripciones, como el de las 8:09. |
| **Checar Oklo** | Revisa `~/Development/oklo-swarm/verified/` y el tablero: cuántos frentes van verificados y cuál está más cerca. |

## Estados (sin modos invisibles)

- **Idle**: el botón dice `Flow`. El picker muestra el estado del turno y
del Flow del daemon (`Turno: activo · 9:32` / `apagado`).
- **Corriendo**: el botón gira y muestra el nombre de la rutina; aparece
una barra sobre el cuadro de texto (`Flow corriendo: …`) con **Parar**
(pulsa el botón Detener de la página) y **×** para descartarla.
- **Terminado**: la barra cambia a `Flow terminado` con **Deshacer**, que
manda al chat la petición de deshacer con el undo log
(`muse-node undo list` / `muse-node undo <seq>`).
- **Error**: la barra lo dice en rojo (`No encontré el cuadro de texto`,
`No pude enviar el mensaje`…) y no se rompe nada: la página sigue igual.
- El picker se maneja con teclado (flechas, Enter, Esc) y el botón tiene
foco visible. El estado siempre se puede consultar en DevTools con
`window.__museFlow.status()`.

## Botón de adjuntar (el "+" de la página, rediseñado)

El compositor oficial de muse.ai trae un "+" fantasma (`<button aria-label="Adjuntar archivo">`,
32 px, sin fondo ni borde) que abre directo el picker de GNOME. Junto al pill
de Flow quedaba pegado y desalineado. Flow lo reemplaza por un **pill propio**
(32 px, borde sutil, icono de clip + caret) que abre un **menú con fuentes**,
en el mismo lenguaje visual que el picker de Flow:

| Opción | Qué hace | Cómo |
|---|---|---|
| **Añadir archivo adjunto** | Abre el picker de archivos de GNOME (igual que el "+" original). | Hace `click()` en el `<input type=file>` oculto de la página. |
| **Añadir carpeta** | Elige una carpeta; **todos** sus archivos (con subcarpetas) se adjuntan. | Crea un `<input type=file webkitdirectory multiple>` propio y entrega los archivos al input de la página vía `DataTransfer`. |
| **Pegar desde el portapapeles** | La imagen que copiaste se adjunta sin guardarla antes. | `navigator.clipboard.read()` → cualquier `image/*` se entrega al input de la página. |
| **Conectores** | *Próximamente* (Gmail, Drive, GitHub…). Deshabilitado, honesto. | — |

- **Nunca se remueve el "+" original**: React es dueño de ese nodo. Se oculta con
  `display:none !important` + `aria-hidden` + `tabindex=-1`, y nuestro pill se
  inserta en su misma posición para que el layout no se mueva.
- **Toda la subida pasa por el canal de Meta**: las opciones 2 y 3 solo entregan
  `File`s al input oculto de la página (`input.files = DataTransfer; dispatch
  change`). React los procesa como si los hubieras elegido a mano, así que los
  chips de adjunto, la subida y el envío son los oficiales. React limpia
  `input.files` tras manejar el `change`; no se lee de vuelta para saber si funcionó.
- **Detección por `aria-label`** en varios idiomas (`Adjuntar archivo`, `Attach
  file`, `Anexar`, `Anexo`, `Subir`, `Upload`, `Pièce jointe`, `Datei
  hinzufügen`, `Allega`, `附件`, `添加`). Nunca se adivina por la forma del SVG.
  Si Meta cambia el layout y no hay "+", **no se toca nada** y Flow usa la
  heurística anterior (junto al micrófono / antes de Enviar).
- **Flow queda a la izquierda del pill attach** (`[⚡ Flow] [📎˅]`) con 6 px de
  margen, en vez de meterse entre el "+" y el texto.
- **Portapapeles**: la API exige que el documento tenga foco (así es en un clic
  real). Si no hay foco o el permiso es negado, se muestra un chip de error y
  no se rompe nada. `clipboard-read` ya está permitido en `main.js`.
- Teclado: `↓` abre, flechas navegan, `Esc` cierra y devuelve el foco al pill.
  Clic fuera del menú lo cierra. `aria-haspopup=menu`, `aria-expanded` sincronizado.
- Diagnóstico: `window.__museFlow.status()` ahora incluye `attachButton` y
  `pageAttachHidden`.

## Rutinas propias

En `~/.config/muse-desktop/flows.json` (mismo perfil que `broker.json`):

```json
{ "routines": [
  { "id": "limpiar-disco", "monogram": "LD", "title": "Limpiar disco",
    "description": "Qué está comiendo espacio en /",
    "prompt": "Revisa con du qué carpetas comen más espacio en el disco raíz y dime qué se puede borrar sin riesgo.",
    "needsTurn": true }
] }
```

- `id` único; una rutina propia con el mismo `id` que una built-in la
reemplaza. `monogram` son 2 letras del chip (si no se pone, salen de las
primeras 2 del título). `needsTurn: true` añade al prompt que pida el
turno en la primera aprobación, y el picker muestra la etiqueta `turno`.
- Si el archivo está mal formado, se ignora y se usan solo las built-in
(queda un aviso en la consola del shell).

## Cómo funciona por dentro

- `main.js` lee `flows.json` + `~/.config/muse-desktop/flows.json` y el
estado de turno/flow (`~/.local/state/lainux-mods/{turn,flow}.json`, solo
lectura), y ejecuta `flow-inject.js` en la página con
`executeJavaScript` en cada `did-finish-load` y `did-navigate-in-page`.
El script inyectado se protege contra doble instalación.
- `flow-inject.js` observa el DOM con `MutationObserver`, encuentra el
cuadro de texto (textarea, contenteditable, con varias estrategias) y
pone el botón junto al micrófono (o junto a Enviar si no hay micro).
Escribe con el setter nativo + evento `input` para que React lo note, y
envía pulsando el botón de Enviar de la página (o Enter si no lo
encuentra). Detecta el fin del streaming buscando el botón Detener de
la página — excluyendo los botones de la propia UI de Flow.
- Una rutina **nunca** amplía un grant ni toca `flow.json`/`turn.json`.
El picker solo lee su estado para mostrarlo.

## Diálogo de aprobación rediseñado

El daemon ya no pregunta con la caja plana de zenity cuando el shell está
arriba: pregunta con una ventana Electron (`approval-dialog.html`) con el
mismo lenguaje visual del picker — fondo oscuro `#0b0b0f`, acento verde
neón `#39ff88`, comando en monoespaciada con scroll (máx. 220 px), carpeta
y huella discretas abajo, botones **Rechazar** / **Permitir** grandes y
claros, y **Aprobar todo este turno** solo cuando la petición está dentro
de una carpeta ya autorizada. La cuenta atrás del auto-deny (110 s) se ve
ticking arriba del cierre.

- **Solo ratón, como quedó acordado**: la página anula todos los eventos
de teclado y los botones llevan `tabindex="-1"`; además el proceso
principal devuelve el foco a la ventana que estabas usando con xdotool
(el mismo truco de `ask-dialog.js`). Sin xdotool, el anulado de teclado
en la página sigue valiendo.
- **Fail-closed**: cerrar la ventana, el timeout, un fallo de carga o una
cancelación resuelven en negar.
- **Fallback**: si el shell está caído o es viejo (no conoce
`approval.ask`), el canal de escritorio (`lib/approval-desktop.js`)
pregunta con zenity exactamente como antes. Si otro canal (Telegram)
responde primero, el canal de escritorio se abstiene sin abrir un
segundo diálogo.
- El diálogo corre con `contextIsolation` + preload mínimo: la página
solo puede recibir los datos y responder con un clic.
- Probarlo sin ejecutar nada: `muse-node desktop test` (pide Permitir,
Rechazar o Aprobar todo este turno con un comando de ejemplo).

## Archivos

| Archivo | Qué es |
|---|---|
| `client/flows.json` | Rutinas built-in. |
| `client/flow-inject.js` | UI inyectada: botón Flow + picker, barra de estado, y el **botón attach** que reemplaza el "+" de la página con su menú (archivo / carpeta / portapapeles). Exporta las funciones puras en Node para los tests. |
| `client/approval-dialog.html` | Diálogo de aprobación (solo HTML/CSS/JS, sin recursos externos). |
| `client/approval-preload.js` | Puente mínimo del diálogo (responder + recibir datos). |
| `client/approval-dialog.js` | Ventana del diálogo en el proceso principal (foco con xdotool, timeout, cancelación). |
| `client/main.js` | Inyecta Flow al navegar; método `approval.ask` en el broker. |
| `client/broker.js` | La señal de cancelación viaja en ambos sentidos (el diálogo se cierra si otro canal responde). |
| `daemon/lib/approval-desktop.js` | Canal de escritorio con fallback a zenity. |
| `daemon/lib/approval.js` | Exporta `TURN_BUTTON` (sin cambios de comportamiento). |
| `daemon/bin/muse-node` | El canal de escritorio es el primero; `muse-node desktop test`. |
| `client/test/flow-inject.test.js` | Tests del Flow con DOM falso (ciclo completo). |
| `client/test/approval-dialog.test.js` | Tests estructurales del diálogo. |
| `daemon/test/approval-desktop.test.js` | Tests del canal (broker, fallback, no doble diálogo). |

## Verificación

```bash
node --check apps/muse/client/*.js apps/muse/daemon/lib/approval-desktop.js
node --test apps/muse/client/test/*.test.js   # Flow 17 + diálogo 6
cd apps/muse/daemon && npm test               # suite completa
```

Smoke test del shell (perfil temporal, Xvfb; no toca la GUI viva):
arranca el shell del worktree, verifica `[muse-flow]` en el log y
`window.__museFlow.status()`, y pide un `approval.ask` de prueba con
timeout corto para ver el diálogo aparecer y negarse solo. Ver FLOW.md de
la rama para el comando exacto.

## Pendiente de verificar en vivo (con la GUI ya aplicada)

- Que el botón se adjunte junto al micrófono en el DOM real de muse.ai
(los selectores se probaron contra un DOM falso; el `status()` lo
confirma: `attached` y `composerFound`).
- Clic real en Permitir/Rechazar del diálogo nuevo (el smoke test cubre
apertura + auto-deny por timeout; el clic lo confirma la primera
aprobación real).
- El picker con las rutinas personalizadas de `~/.config/muse-desktop/flows.json`.
