# Woobar Management System

SaaS multi-tenant de gestão para bares e restaurantes. PDV, cozinha, delivery, cardápio digital, estoque, CRM e integrações fiscais em uma única plataforma.

## O que é

- PDV e caixa
- Mesas e comandas
- KDS (Kitchen Display System) para cozinha e bar
- Delivery com Kanban e mapa
- Cardápio digital via QR Code e totem (kiosk)
- Fichas de bar
- Ingressos e couvert artístico
- Estoque
- CRM de clientes
- Marketing
- Impressão térmica ESC/POS com print-agent local
- Módulo fiscal NFC-e (sidecar PHP com sped-nfe)
- Integrações de marketplace (iFood, Uber Eats, Rappi, 99Food)
- WhatsApp via WAHA
- Painel SaaS master multi-estabelecimento com 8 papéis e RBAC

## Stack

| Camada | Tecnologias |
|---|---|
| Frontend | React 19, Vite 6, Tailwind CSS 4, React Router 7 (pasta `src/`) |
| Backend | Node 22, Express 4, SQLite (better-sqlite3, WAL), JWT, Zod, WebSocket (pasta `server/`) |
| Sidecar fiscal | PHP 8.3, sped-nfe (pasta `fiscal/`) |
| Agente de impressão | Node (pasta `print-agent/`) |
| Testes do servidor | Vitest (pasta `server/test/`, 67 testes) |

## Como rodar localmente

1. Instalar Node.js 22 ou superior e npm.
2. Clonar o repositório.
3. Copiar os arquivos de ambiente: `cp .env.example .env` na raiz (frontend e Compose) e `cp server/.env.example server/.env` (backend).
4. Editar `.env` e definir `JWT_SECRET` com no mínimo 32 caracteres:
   ```bash
   openssl rand -hex 32
   ```
   Variáveis opcionais: `FREELLM_API_KEY`, `FREELLM_MODEL` (padrão: `auto`), `VITE_API_URL` (padrão em dev: `http://localhost:3001/api`; em produção: `/api`), `VITE_GOOGLE_MAPS_API_KEY`.
5. Instalar dependências: `npm install`.
6. Rodar o desenvolvimento:
   - `npm run dev:all` — sobe web (porta 3000) e API (porta 3001) juntas.
   - Alternativamente, `npm run dev` (só web) e `npm run dev:server` (só API) em terminais separados.
7. Opcional: popular dados com `npm run seed` (ou `npm run seed:users` apenas para usuários).

## Scripts úteis

| Script | Descrição |
|---|---|
| `npm run dev` | Web em modo dev (porta 3000) |
| `npm run dev:server` | API em modo dev (porta 3001) |
| `npm run dev:all` | Web + API juntas |
| `npm run build` | Build do frontend |
| `npm run build:server` | Build do backend |
| `npm run build:all` | Build completo |
| `npm run lint` | Typecheck do frontend (`tsc --noEmit`) |
| `npm start` | Sobe o servidor compilado |
| `npm run seed` | Popula o banco com dados iniciais (estabelecimento, cardápio e usuários) |
| `npm run seed:users` | Popula apenas usuários |

## Testes

```bash
cd server && npm test
```

Executa a suíte Vitest do servidor (67 testes) localizada em `server/test/`.

## Deploy em produção (Docker + Portainer)

Build multi-stage via `Dockerfile` na raiz. Orquestração com `docker-compose.yml` (serviços `woobar`, `caddy` e `fiscal`). Caddy atua como TLS e reverse proxy. A stack é pensada para Portainer Stack.

Imagens publicadas no GHCR:

- `ghcr.io/wootechsc/woobar:main`
- `ghcr.io/wootechsc/woobar-fiscal:main`

Health check: `GET /api/health`.

### Variáveis obrigatórias da stack

| Variável | Observação |
|---|---|
| `JWT_SECRET` | No mínimo 32 caracteres |
| `APP_DOMAIN` | Domínio do serviço |
| `APP_URL` | URL pública (ex.: `https://dominio.example`) |
| `CORS_ORIGIN` | Origem permitida para o frontend |
| `FISCAL_TOKEN` | Token de autenticação do sidecar fiscal |

### Seed inicial e bootstrap

```bash
docker exec woobar node dist/db/seed.js
```

Exige `SEED_ADMIN_PASSWORD` e `SEED_STAFF_PASSWORD` (mínimo 12 caracteres). Não existem credenciais padrão em produção.

Bootstrap opcional de Mega Admin: definir `MEGA_ADMIN_EMAIL` + `MEGA_ADMIN_PASSWORD` (mínimo 12 caracteres) na stack.

### Backups

O SQLite é copiado automaticamente a cada 24 h (padrão), mantendo os últimos 14 arquivos.

### Segredos

Segredos (`JWT_SECRET`, `FISCAL_TOKEN`, senhas de seed, credenciais de marketplaces, token do Mercado Pago, chave FreeLLM) nunca são commitados no repositório nem embutidos no bundle do frontend. Eles são injetados exclusivamente por meio das variáveis de ambiente da stack.

## Documentação

- `docs/DEPLOY.md` — detalhe do deploy em produção.
- `docs/PORTAINER-WOOTECH.md` — guia específico para Portainer.
- `DEV/` — arquitetura, especificações e handoff de desenvolvimento.
- `.github/workflows/ci.yml` — pipeline de CI (typecheck, testes, auditoria de dependências, validação do docker-compose, build completo e build da imagem Docker).
- `.github/workflows/docker-publish.yml` — publicação das imagens no GHCR.

## O que ainda depende de homologação externa

Os itens abaixo não são validados apenas pelo código e exigem credenciais, certificados ou equipamentos reais:

- Homologação fiscal junto à SEFAZ, com certificado A1 e registro de CSC.
- Credenciais e homologação de cada marketplace (iFood, Uber Eats, Rappi, 99Food).
- Gateway do Mercado Pago (conta credenciada e chaves de API).
- Pareamento e calibração da impressora térmica física com o print-agent.
