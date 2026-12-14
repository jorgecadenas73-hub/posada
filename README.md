# Posada Navideña 2026 — Registro, boletos con QR y control de acceso

- **Registro público** (`/`): la persona captura nombre, domicilio (obligatorio), teléfono (obligatorio) y correo (opcional). Puede llevar 1 acompañante, con los mismos campos. Se genera un boleto con QR por cada persona.
- **Boletos** (`/boleto.html?k=…`): cada boleto se puede descargar como imagen PNG.
- **Administración** (`/admin.html`): solo con contraseña. Lista, búsqueda, estadísticas, **descargar CSV**, cerrar registro.
- **Escáner** (`/scan.html`): abre la cámara del celular y responde **ACEPTADO**, **YA INGRESÓ** o **NO VÁLIDO**.

## Probar en tu computadora

```bash
npm install
cp .env.example .env      # en Windows: copy .env.example .env
# edita .env y cambia ADMIN_PASSWORD
npm start
```

Abre http://localhost:3000. Requiere Node.js 18 o superior.

## Subir a GitHub

```bash
git init
git add .
git commit -m "Registro Posada 2026"
git branch -M main
git remote add origin https://github.com/TU-USUARIO/posada-2026.git
git push -u origin main
```

`.env` y la carpeta `data/` (la base de datos) están en `.gitignore`: nunca se suben.
Usa un repositorio **privado** si no quieres que sea público.

## Publicarlo (para que la gente entre por un link)

GitHub solo guarda el código; el programa necesita un servidor encendido y **HTTPS** (el celular lo exige para abrir la cámara).

### Opción A — Tu equipo + Cloudflare Tunnel (la más sencilla, gratis)

1. Instala cloudflared (Windows): `winget install Cloudflare.cloudflared`
2. Doble clic a `iniciar-con-cloudflare.bat` (o en dos terminales: `npm start` y `cloudflared tunnel --url http://localhost:3000`).
3. En la ventana del túnel aparece un link `https://algo.trycloudflare.com`. Ese es el link del registro; el escáner está en `/scan.html` y la administración en `/admin.html`.

Importante: el equipo debe estar **encendido y con las dos ventanas abiertas** mientras la gente se registra. El link gratuito **cambia cada vez que reinicias el túnel**; si necesitas un link fijo, usa un túnel con nombre (requiere un dominio en Cloudflare) o la Opción B.

### Opción B — Servidor en la nube (link fijo, no depende de tu equipo)

Sirve cualquier servicio que ejecute Docker o Node (Railway, Render, Fly.io, un VPS). Ya incluye `Dockerfile`.

1. Sube el repositorio a GitHub y conéctalo al servicio.
2. Configura las variables de `.env.example` en el panel del servicio (`ADMIN_PASSWORD`, `SESSION_SECRET`, fecha y lugar).
3. **Monta un volumen/disco persistente en `/data`** (la base queda en `/data/posada.db`). Sin disco persistente, los registros se borran en cada reinicio.
4. El servicio te da un link `https://…` fijo.

## Descargar la información

Entra a `/admin.html` → botón **Descargar CSV**. Abre en Excel con acentos correctos e incluye: código, nombre, tipo (titular/acompañante), domicilio, teléfono, correo, quién registró, fecha de registro y si ya ingresó (con hora).

## Variables de entorno

| Variable | Para qué sirve |
|---|---|
| `ADMIN_PASSWORD` | Contraseña de administrador (mínimo 8 caracteres). Obligatoria. |
| `SESSION_SECRET` | Cadena larga aleatoria para firmar sesiones. |
| `EVENT_NAME`, `EVENT_DATE`, `EVENT_PLACE` | Textos que aparecen en el registro y en el boleto. |
| `MAX_CAPACITY` | Máximo de boletos (0 = sin límite). |
| `DB_PATH` | Ubicación de la base de datos SQLite. |
| `PORT` | Puerto (por defecto 3000). |

## Seguridad

- Los registros solo se leen con sesión de administrador (token firmado, dura 12 h).
- El código del QR es aleatorio (no se puede adivinar) y se marca como usado de forma atómica: dos escaneos simultáneos no pueden aceptar el mismo boleto.
- El teléfono del titular solo puede registrarse una vez. Límite de intentos en registro y login.
- Respalda el archivo `data/posada.db` antes del evento.
