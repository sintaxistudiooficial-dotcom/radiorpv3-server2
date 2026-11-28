# Radio RP Dual System en Render (gratis) · guía paso a paso

Resultado final: una dirección fija y cifrada tipo `wss://radio-dual.onrender.com`, sin abrir puertos ni tener tu PC encendido.

## Qué necesitas
- Una cuenta gratis en **GitHub** (github.com) y otra en **Render** (render.com). Render permite entrar con GitHub, sin tarjeta.
- Esta carpeta (`server.js`, `package.json`, `.gitignore`).

## 1. Subir el servidor a GitHub
1. En GitHub pulsa **+ → New repository**. Nombre: `radio-dual-server`. Márcalo **Private**. Crea el repositorio.
2. En la página del repositorio vacío pulsa **uploading an existing file**.
3. Arrastra los tres archivos de esta carpeta (`server.js`, `package.json`, `.gitignore`) y pulsa **Commit changes**.
   *No subas ningún `config.json`: la clave irá en Render, no en GitHub.*

## 2. Crear el servicio en Render
1. En Render pulsa **New + → Web Service** y conecta tu GitHub. Elige `radio-dual-server`.
2. Rellena:
   - **Name:** `radio-dual` (la dirección será `radio-dual.onrender.com`; si está cogido, Render te dirá otro).
   - **Region:** la más cercana (Frankfurt).
   - **Runtime / Language:** `Node`
   - **Build Command:** `npm install`
   - **Start Command:** `node server.js`
   - **Instance Type:** `Free`
3. Abre **Advanced** y pon **Health Check Path:** `/health`.
4. En **Environment Variables** añade:
   - `ROOM_PASS` = la clave de tu sala (larga y única)
   - `ERLC_SERVER_KEY` = la Server Key de ER:LC de tu servidor (ver LEEME-DUAL.md)
   - `NODE_VERSION` = `22`
5. Pulsa **Create Web Service**. Espera a que ponga **Live** (unos minutos).

## 3. Probar
- Abre `https://radio-dual.onrender.com/health` (con tu nombre). Debe salir `{"ok":true}`.
- En la radio: Menú → Red → Servidor: `wss://radio-dual.onrender.com` (**sin puerto**, con `wss`), Sala: `principal`, Clave: la de `ROOM_PASS`. Pulsa Conectar.

## 4. Que no se duerma (importante)
El plan gratis **se duerme tras 15 minutos sin tráfico** y tarda cerca de un minuto en despertar. La radio se reconecta sola al despertar.
Para evitarlo:
1. Crea una cuenta gratis en **uptimerobot.com**.
2. **Add New Monitor → HTTP(s)**, URL: `https://radio-dual.onrender.com/health`, intervalo **5 minutos**.
3. Esto lo mantiene despierto. El plan gratis ofrece 750 horas al mes, suficientes para un servicio encendido todo el mes.
*No puedo garantizar que Render no cambie sus condiciones; revisa su política si lo usas en serio.*

## Si algo falla
| Síntoma | Causa probable |
|---|---|
| Render dice «Build failed» | Falta `package.json` o no se subió bien. Revisa los tres archivos en GitHub. |
| `/health` tarda mucho la primera vez | Se estaba despertando. Es normal en el plan gratis. |
| La radio dice «Clave incorrecta» | La clave no coincide con `ROOM_PASS` (revisa mayúsculas y espacios). |
| La radio dice «Reintentando» | Dirección mal escrita o servicio dormido. Prueba `/health` en el navegador. |
| No funciona el mapa de ER:LC | Falta `ERLC_SERVER_KEY` o está mal. Tras cambiarla, Render reinicia solo. |

## Cambiar la clave o la Server Key más adelante
Render → tu servicio → **Environment** → edita el valor → **Save**. Se reinicia solo.
