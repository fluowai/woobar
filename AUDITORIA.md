# Auditoria — Woobar (fluowai/woobar)

> **Data:** 2026-12-09
> **Branch auditada:** `main` (commit `7d90729` — "chore: harden production deployment")
> **Auditor:** fábrica de software (Muse/Gertrudes) — geração de texto/código via FreeLLM, verificações por CLI
> **Contexto:** servidor da WooTech (Portainer) fora do ar no momento da auditoria; tudo que depende dele (deploy, containers, health em produção) está **bloqueado e não foi validado**. A stack `woobaroficial` já implantada em 08/12 não foi tocada.

---

## 1. O que é o projeto

**Woobar Management System** — SaaS multi-tenant de gestão para bares e restaurantes.

Módulos implementados:

- PDV e caixa (abertura, vendas, sangria, fechamento)
- Mesas e comandas (incl. transferência e conferência de conta)
- KDS (cozinha/bar) com WebSocket em tempo real
- Delivery com Kanban, entregadores e mapa (Leaflet / Google Maps)
- Cardápio digital via QR Code e totem (kiosk)
- Fichas de bar, ingressos e couvert artístico
- Estoque (com baixa de insumos — ver §6)
- CRM de clientes e marketing
- Impressão térmica ESC/POS (serviço + `print-agent` local)
- Módulo fiscal NFC-e (sidecar PHP com `sped-nfe`)
- Hub de canais/marketplaces: iFood, Uber Eats, Rappi e 99Food (adapters, polling e webhooks)
- WhatsApp via WAHA
- Painel SaaS master multi-estabelecimento, com 8 papéis e RBAC (`superadmin`, `admin`, `manager`, `waiter`, `kitchen`, `pantry`, `courier`, `attendant`)

## 2. Stack

| Camada | Tecnologias |
|---|---|
| Frontend | React 19, Vite 6, Tailwind CSS 4, React Router 7 — `src/` |
| Backend | Node 22, Express 4, SQLite (`better-sqlite3`, WAL), JWT, Zod, WebSocket (`ws`) — `server/` |
| Sidecar fiscal | PHP 8.3, `nfephp-org/sped-nfe` — `fiscal/` |
| Agente de impressão | Node puro — `print-agent/` |
| Deploy | Dockerfile multi-stage + Caddy (TLS/reverse proxy) + `docker-compose.yml`, pensado para Portainer Stack |
| Imagens | `ghcr.io/fluowai/woobar:main` e `ghcr.io/fluowai/woobar-fiscal:main` |
| Testes | Vitest (servidor, `server/test/`) — 67 testes |
| CI | GitHub Actions — `.github/workflows/ci.yml` e `docker-publish.yml` |

## 3. Como roda

```bash
npm ci                # raiz (web) — Node 22+
npm ci --prefix server
cp .env.example .env              # raiz (frontend + Compose)
cp server/.env.example server/.env  # backend — JWT_SECRET obrigatório (mín. 32 chars)
npm run dev:all       # web :3000 + API :3001
npm run build:all     # build frontend (Vite) + backend (tsc)
npm start             # sobe o servidor compilado (serve o frontend em produção)
cd server && npm test # suíte Vitest
```

Produção (Portainer): stack com `docker-compose.yml` (serviços `woobar`, `caddy`, `fiscal`), rede externa `woo-network`, volumes `woobar_data`/`woobar_uploads`/`fiscal_storage`. Variáveis obrigatórias da stack: `JWT_SECRET`, `APP_DOMAIN`, `APP_URL`, `CORS_ORIGIN`, `FISCAL_TOKEN`. Health check: `GET /api/health` (valida também o SQLite). Detalhes em `docs/DEPLOY.md`.

## 4. CI

`ci.yml` (push em `main`/`master` e PRs): instala dependências web e server, typecheck web (`npm run lint`) e server (`tsc --noEmit`), testes do servidor, `npm audit --audit-level=high` (web e server), `docker compose config -q`, `npm run build:all` e `docker build`. `docker-publish.yml` publica as imagens no GHCR a cada push em `main`/tag.

## 5. Resultados da verificação local (2026-12-09)

Ambiente: Node v24.22.1, npm 10.9.4, sem Docker e sem PHP instalados.

| Verificação | Antes da correção | Depois da correção |
|---|---|---|
| `npm ci` (web + server) | OK (305 + 254 pacotes) | OK (lock renomeado validado) |
| Typecheck web (`npm run lint`) | OK (exit 0) | OK |
| Typecheck server (`tsc --noEmit`) | OK (exit 0) | OK |
| Testes do servidor (`npm test`) | **66/67 — 1 falha** | **67/67 — todos verdes (32s)** |
| Build completo (`npm run build:all`) | OK (Vite 52,7s + `tsc`) | OK |
| Smoke test do servidor compilado | — | OK: `GET /api/health` → 200 `{"status":"ok","db":true}`; login sem body → 400; rota inexistente → 404; boot e shutdown limpos |
| `print-agent` (`node --check`) | OK | OK |
| Varredura de segredos no Git | nenhum segredo (só `.env.example`/placeholders) | idem |
| `docker compose config -q` / `docker build` | **não validado — sem Docker local** | idem (coberto pelo CI) |
| `php -l` no sidecar fiscal | **não validado — sem PHP local** | idem |
| `npm audit` | **bloqueado — registry responde 403 (`policy_denied`) neste ambiente** | idem (no CI do GitHub deve funcionar) |

## 6. Defeito encontrado e corrigido (Fase 2)

### 6.1 Chamadas ao Mercado Pago sem timeout — teste PIX travava (corrigido)

**Sintoma:** `test/payments.test.ts` — "cria cobrança PIX pública com QR Code e Copia e Cola" (e, na execução isolada, também "simula aprovação de pagamento") estourava o timeout de 20s do Vitest. A API do Mercado Pago medida a partir deste ambiente respondeu em ~9,5s num `curl`, com grande variação; o `fetch` do Node não retornava dentro dos 20s e nunca caía no fallback.

**Causa-raiz:** em `server/src/services/payments/service.ts`, os dois `fetch` para `https://api.mercadopago.com` (`createPixCharge` e `handleMercadoPagoWebhook`) não tinham timeout. Sem ele, um gateway lento/travado deixa a requisição pendente para sempre: em testes, estoura o timeout do Vitest sem acionar o fallback simulador; em produção, trava a criação da cobrança PIX do cliente.

**Correção:** constante exportada `MERCADO_PAGO_TIMEOUT_MS = 10_000` e `signal: AbortSignal.timeout(MERCADO_PAGO_TIMEOUT_MS)` nos dois `fetch`. O `AbortError` cai nos `catch` já existentes: fora de produção vai para o PIX simulado local; em produção retorna erro claro; no webhook retorna `{ handled: false }` para o Mercado Pago retentar.

**Validação:** `test/payments.test.ts` passou de 2 falhas/60s para **6/6 em 3,7s**; suíte completa **67/67**.

### 6.2 Nome e versão do pacote raiz estavam errados (corrigido)

`package.json` (raiz) ainda se chamava `react-example`, versão `0.0.0` — resquício do template do AI Studio. Renomeado para `woobar`, versão `1.0.0` (igual ao servidor), com `package-lock.json` sincronizado (só nome/versão alterados) e `npm ci` revalidado.

### 6.3 README era o template do AI Studio (corrigido)

O `README.md` ainda trazia o banner do Google AI Studio e "Run and deploy your AI Studio app". Reescrito com descrição real do projeto, stack, como rodar, scripts, testes, deploy (Docker + Portainer) e o que depende de homologação externa. O conteúdo da seção Docker original (variáveis obrigatórias) foi preservado no novo README e em `docs/DEPLOY.md`.

## 7. O que NÃO foi alterado / ficou pendente

- **Mesmo padrão de `fetch` sem timeout em outros clientes** (`server/src/services/ifood/client.ts`, `uber/client.ts`, `rappi/client.ts`, `food99/client.ts`, `waha.ts`, `fiscal.ts`, `routes/proxy.ts`): mesmo risco de requisição pendente para sempre em caso de API lenta. Fora do escopo deste PR; recomendado criar um helper compartilhado de fetch com timeout e migrar esses clientes numa próxima rodada.
- **Docs `DEV/` com trechos desatualizados** (datas de out/nov-2026, notas de ambiente antigo). Não bloqueiam; revisão de docs fica para uma próxima rodada.
- **`src/data/menu.ts` e `src/data/users.ts` contêm dados mock** (cardápio e usuários de exemplo). Não foi confirmado se alguma tela ainda os usa em vez da API — verificar com teste visual antes do go-live.
- **CI não valida o PHP do sidecar fiscal** (não há etapa `php -l`/`composer validate` no `ci.yml`); o fiscal só é validado pelo build da imagem no `docker-publish.yml`.

## 8. O que falta para funcionar 100% (depende de fatores externos)

Estes itens não são validáveis só com código — exigem credenciais, certificados, equipamentos ou o servidor no ar:

1. **Servidor WooTech/Portainer fora do ar no momento da auditoria** — deploy da stack `woobaroficial`, health em produção e teste fim a fim não foram validados. Pendente do servidor voltar.
2. **Homologação fiscal (SEFAZ):** certificado A1 e CSC da empresa + testes reais de NFC-e no sidecar fiscal.
3. **Marketplaces:** credenciais reais e homologação contratual de iFood, Uber Eats, Rappi e 99Food (os adapters estão prontos; as URLs da 99Food não são públicas e são configuráveis por canal).
4. **Gateway Mercado Pago:** conta credenciada e `access_token` real (hoje o código só cai no simulador sem credencial).
5. **WhatsApp (WAHA):** chip/sessão dedicado e pareamento.
6. **Impressora térmica:** instalar o `print-agent` no computador do balcão e testar impressão real de cupom/comanda.
7. **Seed e senhas em produção:** rodar o seed com `SEED_ADMIN_PASSWORD`/`SEED_STAFF_PASSWORD` fortes e trocar as senhas no primeiro login; opcionalmente provisionar o Mega Admin via `MEGA_ADMIN_EMAIL`/`MEGA_ADMIN_PASSWORD`.
8. **Decisão de SQLite vs PostgreSQL** para operação multiunidade (registrada em `DEV/EXECUTION-STATUS.md`, sem decisão).
9. **Validação visual em navegador** das telas principais (PDV, mesas, KDS, `/users`, `/fiscal`, `/channels`) antes do go-live.

## 9. Segurança (verificado)

- Nenhum segredo commitado no Git (varredura por padrões de chaves/tokens/PEM — só `.env.example` e placeholders).
- `JWT_SECRET` e `FISCAL_TOKEN` obrigatórios em produção, com tamanho mínimo validado em `server/src/lib/env.ts`; sem senha padrão no seed em produção.
- `bootstrapMegaAdmin` só provisiona com credenciais vindas do ambiente; senha mínima de 12 caracteres.
- Tokens de pagamento mascarados na exibição (`***`); modo mock proibido em produção.
- Rate limit global e específico para login/cadastro; CSP/HSTS via Helmet; CORS restrito por `CORS_ORIGIN`.
