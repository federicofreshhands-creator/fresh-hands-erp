# Fresh Hands · gestión

App web para manejar Fresh Hands entre socios: clientes, productos, stock por depósito (Buenos Aires y Rosario), cotizaciones con listas de precios o precio a mano, pedidos, entregas y cobranzas. Se instala en el celular como app.

Los datos no están en este repositorio: viven en una base de Supabase, y cada persona entra con su usuario.

## Cómo está armada

- `index.html`: la app (pantallas, cálculos, PDF).
- `nube.js`: ingreso con usuario, sincronización en vivo con Supabase, listas de precios, usuarios, modo sin señal.
- `schema.sql`: tablas, permisos y funciones de la base. Se corre una vez en el SQL Editor de Supabase (se puede volver a correr sin perder datos).
- `sw.js` y `manifest.webmanifest`: lo que permite instalarla y abrirla sin señal.
- `supabase.js`: librería oficial de Supabase (v2), incluida para no depender de otro sitio.
- `pruebas/e2e.mjs`: prueba de punta a punta contra un Supabase local.

## Conexión

La primera vez la app pide la *Project URL* y la *Publishable key* del proyecto de Supabase (en Project Settings → API Keys). Nunca pegues la clave secreta (`sb_secret_...`): la app la rechaza.
El administrador comparte la conexión con los demás desde **Usuarios → Copiar link de invitación**.
