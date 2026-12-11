```
npm install
npm run dev
```


## Authentication (local via Tailscale + production)

### Unified baseline
- **One canonical public API URL** in server env: **`BETTER_AUTH_URL`** (must match the Expo app’s **`EXPO_PUBLIC_BACKEND`**).
- **CORS** and Better Auth **`trustedOrigins`** share the same rules in [`src/lib/auth-origins.ts`](src/lib/auth-origins.ts). Optional extra origins: **`TRUSTED_ORIGIN_EXTRA`** (comma-separated). Verbose logs: **`AUTH_DEBUG=1`**.
- In development, **`resolvePublicApiUrl()`** may also use legacy **`TAILSCALE_BACKEND_URL`** or **`BACKEND_URL`** if `BETTER_AUTH_URL` is unset (see that file).

### Environments
- **Local (Tailscale / LAN)**: Set **`BETTER_AUTH_URL`** to the exact HTTPS origin where this server is reached (include non-default port if used). Same value as **`EXPO_PUBLIC_BACKEND`** in the Expo app.
- **Production (Coolify)**: Use the HTTPS origin Coolify assigns where **`/api/*`** reaches this service and the web app is served (single hostname when configured that way). Set **`BETTER_AUTH_URL`** to that origin.

### OAuth redirect URIs (Google/Apple)
Register the **exact** callback URL for the API origin (not a different host than `BETTER_AUTH_URL`):

- `{BETTER_AUTH_URL}/api/auth/callback/google`
- `{BETTER_AUTH_URL}/api/auth/callback/apple`

Example (prod API host): `https://fsowkw4soogsgw08c0o8w8ws.clustercluster.de/api/auth/callback/google`

### Native (Expo iOS/Android) social sign-in requirement
Native social login uses the Expo authorization proxy route from `@better-auth/expo`:

- `/api/auth/expo-authorization-proxy`

If this route is missing, native social sign-in will fail with **404**.

## NVC Knowledge Base Dashboard

The project includes a SvelteKit dashboard for managing the NVC Knowledge Base, served from the same Hono backend.

### Building the Dashboard

```bash
# Install all dependencies (including dashboard)
npm install

# Build the dashboard
npm run build:dashboard

# Or build everything
npm run build:all
```

### Running

```bash
# Start backend (serves dashboard at root)
npm run dev
```

### Dashboard Development

For dashboard development with hot reload:

```bash
npm run dev:dashboard
```

This runs the SvelteKit dev server separately for development.
