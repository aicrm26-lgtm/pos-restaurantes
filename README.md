# POS Restaurantes · sitio web con IA

Sistema POS web multi-restaurante. Primer cliente: **Flor de'li** (`/flordeli`).

- `/` → página de inicio (el cliente escribe el código de su restaurante)
- `/flordeli` → POS de Flor de'li (admin y operador con PIN)
- `/plataforma` → panel tuyo para crear/suspender restaurantes (pide `PLATFORM_KEY`)

## Desplegar en Render (Blueprint)

1. Sube esta carpeta a un repositorio de GitHub (privado).
2. En Render: **New → Blueprint** → conecta el repositorio. Render lee `render.yaml` y crea:
   - el sitio web `pos-restaurantes` (Node)
   - la base de datos `pos-db` (PostgreSQL)
3. Cuando lo pida, llena:
   - `ANTHROPIC_API_KEY`: tu clave de la API de Claude (console.anthropic.com) para el asistente IA
   - `FLORDELI_PIN_ADMIN` y `FLORDELI_PIN_OP`: PIN iniciales de Flor de'li (si los dejas vacíos quedan 1234 / 0000; cámbialos luego en Ajustes)
4. **Apply**. Al terminar, abre `https://<tu-servicio>.onrender.com/flordeli`.
5. La clave del panel de plataforma la ves en Render → servicio → Environment → `PLATFORM_KEY`.

### Dominio propio
Render → servicio → Settings → Custom Domains → agrega p. ej. `pos.tudominio.com` y crea el registro CNAME que indique Render. HTTPS es automático.

## Variables de entorno

| Variable | Para qué |
|---|---|
| `DATABASE_URL` | Conexión a Postgres (Render la llena sola) |
| `SESSION_SECRET` | Firma las sesiones (Render la genera) |
| `PLATFORM_KEY` | Clave del panel `/plataforma` (Render la genera) |
| `ANTHROPIC_API_KEY` | Asistente IA |
| `AI_MODEL` | Modelo de Claude (por defecto `claude-sonnet-5-5`) |
| `DATABASE_SSL` | `true` solo si conectas con la URL externa de Postgres |

## Correr en tu computador

```bash
npm install
DATABASE_URL=postgresql://usuario@localhost:5432/pos node server.js
# abre http://localhost:3000/flordeli
```

## Cómo funciona
- Cada restaurante tiene sus datos aislados (carta, pedidos, inventario, cierres).
- Los dispositivos se sincronizan en tiempo real (Server-Sent Events).
- Al cobrar, el servidor descuenta el inventario según las recetas.
- PINs guardados con hash (scrypt); sesiones firmadas de 30 días; límite de intentos de login.

## Pendiente para producción completa
- Facturación electrónica DIAN (documento equivalente POS) vía proveedor tecnológico.
- Impresión de comandas en impresora térmica.
- Pagos integrados (Wompi / Bold), menú QR, pedidos por WhatsApp.
