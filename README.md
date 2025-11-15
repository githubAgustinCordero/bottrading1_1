# BotTrading1 — Backend y UIs

Este proyecto incluye un servidor Node.js (Express) y dos interfaces web para simular trading con datos públicos de Binance.

## Requisitos
- Debian 12 (u otro Linux)
- Node.js 18+ recomendado (para `fetch` global). Si usas Node < 18, el servidor hace `import('node-fetch')` automáticamente.

## Instalación

```bash
# Instalar Node.js en Debian 12 (Bookworm)
sudo apt update
sudo apt install -y nodejs npm
# (Opcional) NodeSource para versiones más recientes
# curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
# sudo apt install -y nodejs

# Instalar dependencias
cd /var/www/agubot.ddns.net/bottrading1
npm ci || npm install
```

## Arranque local

```bash
cd /var/www/agubot.ddns.net/bottrading1
npm start
# Escucha en 3000 por defecto
```

## Systemd (servicio)

Copia el archivo `bottrading1.service` a `/etc/systemd/system/` y habilítalo:

```bash
sudo cp /var/www/agubot.ddns.net/bottrading1/bottrading1.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now bottrading1
sudo systemctl status bottrading1
```

Contenido del servicio:

```ini
[Unit]
Description=BotTrading1 Service
After=network.target

[Service]
Type=simple
WorkingDirectory=/var/www/agubot.ddns.net/bottrading1
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
Environment=NODE_ENV=production

[Install]
WantedBy=multi-user.target
```

## Proxy inverso

La UI llama a `https://TU_DOMINIO/bottrading1/api/...`. Configura el proxy para enviar a `http://127.0.0.1:3000/bottrading1`.

### Nginx

```
location /bottrading1/ {
    proxy_pass http://127.0.0.1:3000/bottrading1/;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
}
```

### Apache (a2enmod proxy proxy_http)

```
ProxyPass        /bottrading1/ http://127.0.0.1:3000/bottrading1/
ProxyPassReverse /bottrading1/ http://127.0.0.1:3000/bottrading1/
```

## Notas
- El servidor también expone rutas en raíz (`/api/...`) por si prefieres mapear `/bottrading1` directamente al raíz del backend.
- El estado se guarda en `state.json` junto al `server.js`.
- Endpoints clave: `/api/status`, `/api/trade`, `/api/close`, `/api/start-bot`, `/api/stop-bot`, `/api/reset`, `/api/clear-history`.