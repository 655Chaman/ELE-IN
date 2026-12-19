# PARANOIA FRAMEWORK: NEVER COPY .env INTO THIS IMAGE. NEVER HARDCODE SECRETS AS ENV INSTRUCTIONS. ALL SECRETS ARE INJECTED AT RUNTIME VIA CONTAINER ORCHESTRATION (K8s Secrets, Docker Compose environment).

# --- Builder Stage ---
FROM node:20-alpine AS builder

WORKDIR /app

ARG VITE_SUPABASE_URL
ARG VITE_SUPABASE_ANON_KEY
ARG VITE_API_URL=""
ARG VITE_SENTRY_DSN=""
ENV VITE_SUPABASE_URL=$VITE_SUPABASE_URL
ENV VITE_SUPABASE_ANON_KEY=$VITE_SUPABASE_ANON_KEY
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_SENTRY_DSN=$VITE_SENTRY_DSN

COPY package*.json ./
# Install dependencies for build
RUN npm ci

COPY index.html vite.config.ts tsconfig*.json ./
# Copy all module directories
COPY core/ core/
COPY accounts/ accounts/
COPY admin/ admin/
COPY campaigns/ campaigns/
COPY dashboard/ dashboard/
COPY inbox/ inbox/
COPY integrations/ integrations/
COPY knowledge/ knowledge/
COPY leads/ leads/
COPY public/ public/
COPY frontend/tailwind.config.js frontend/components.json ./

# Build the SPA
RUN npm run build:frontend

# --- Runtime Stage ---
FROM nginx:alpine AS runtime

ENV PORT=80
ENV BACKEND_UPSTREAM=http://backend:8000

# Permit non-root nginx worker to bind port 80 and own runtime PID/cache/template dirs
RUN apk add --no-cache libcap \
    && setcap 'cap_net_bind_service=+ep' /usr/sbin/nginx \
    && mkdir -p /etc/nginx/templates \
    && chown -R nginx:nginx /var/cache/nginx /var/log/nginx /etc/nginx/conf.d /etc/nginx/templates \
    && touch /var/run/nginx.pid \
    && chown nginx:nginx /var/run/nginx.pid

# Never copy node_modules or .env into the final image (multi-stage achieves this)
COPY --from=builder --chown=nginx:nginx /app/dist /usr/share/nginx/html
COPY frontend/nginx.conf /etc/nginx/templates/default.conf.template

USER nginx

# NGINX envsubst renders /etc/nginx/conf.d/default.conf from PORT and BACKEND_UPSTREAM at container boot
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD wget -q --spider http://localhost:${PORT}/ || exit 1

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
