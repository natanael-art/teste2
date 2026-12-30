# Portal estático na Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/josiely-barbosa-santos/portal/tree/main/template-estatico)

Publica o portal estático de um slug usando **Workers static assets**.

## Como publicar

1. Clique no botão **Deploy to Cloudflare** acima.
2. Na tela de configuração, altere **apenas `PORTAL_SLUG`** para o slug do portal desejado (ex.: `taiobeiras-mg/saude/assistencia-farmaceutica`).
3. Confirme o nome do Worker e conclua. O build executa `gerar-estatico.mjs` e publica o diretório `static/`.

> O botão oficial da Cloudflare não encaminha parâmetros extras na URL (por isso o slug é informado no único campo da tela de setup). Todos os outros valores já têm padrão.
>
> O `build.mjs` lê `PORTAL_SLUG` de `process.env`, `.env`/`.dev.vars` ou `wrangler.toml [vars]` (nesta ordem). Caso a sua conta não reescreva o `wrangler.toml` do repositório clonado com o valor da tela de setup, defina `PORTAL_SLUG` também em **Settings > Build > Build variables and secrets**.

## Capturar a URL do deploy

- `npm run deploy` gera, publica e grava a URL em `deploy-url.txt` e `deploy-info.json`, além de exibi-la no log como `URL DO DEPLOY`.
- Qualquer deploy (inclusive o feito pelo botão) responde em **`GET /__deploy-url`** com a URL pública atual — funciona também se você configurar um domínio customizado, pois a URL é derivada da própria requisição.
- No painel da Cloudflare, a URL também aparece em **Workers & Pages > <seu Worker> > Deployments**.

## Reconstruir de tempos em tempos

O Workers Builds não tem agendamento nativo, mas suporta **Deploy Hooks** (uma URL de POST que dispara um novo build). O template já traz o cron pronto no mesmo Worker:

1. Após o primeiro deploy, acesse **Workers & Pages > <seu Worker> > Settings > Builds > Deploy Hooks** e crie um hook para a branch `main`.
2. Copie a URL gerada e salve-a como secret do Worker:

   ```bash
   npx wrangler secret put CF_DEPLOY_HOOK_URL
   ```

   (ou em **Settings > Variables and Secrets**, como texto criptografado)

3. Pronto: `[triggers] crons = ["0 */6 * * *"]` em `wrangler.toml` faz `worker.js` chamar o Deploy Hook a cada 6 horas (UTC). Sem o secret, o cron não faz nada e o site segue normal. Altere a expressão cron para mudar a frequência; para disparar manualmente, use `npm run rebuild` com `CF_DEPLOY_HOOK_URL` no ambiente.

**Alternativa com GitHub Actions:** se preferir agendar no GitHub, renomeie `.github/workflows/rebuild.yml.example` para `rebuild.yml`, defina o mesmo Deploy Hook como secret `CF_DEPLOY_HOOK_URL` do repositório e remova `[triggers]` de `wrangler.toml` (evita builds duplicados).

## Como funciona

- `wrangler.toml`: `[assets] directory = "./static"`, `[vars] PORTAL_SLUG = ...`, `main = "worker.js"` e `[triggers]` para o rebuild periódico.
- `worker.js`: expõe `/__deploy-url` e o handler `scheduled()` que aciona o Deploy Hook; não interfere no serving dos assets.
- `package.json`: `build` roda `node build.mjs`, `deploy` roda `node deploy.mjs` (build + `wrangler deploy` + captura da URL), `rebuild` aciona o Deploy Hook; `cloudflare.bindings.PORTAL_SLUG.description` orienta o campo único da tela de setup.
- `build.mjs`: lê `PORTAL_SLUG` de `process.env`, `.env`/`.dev.vars` ou `wrangler.toml [vars]` (nesta ordem), e chama `gerar-estatico.mjs`, que baixa `index.html`, CSS, runtimes e `assets/js/portal-estatico.js` de `PORTAL_ORIGEM` (padrão `https://institucionais.pages.dev/`).
- `gerar-estatico.mjs`: gerador autônomo; a única dependência de build é `jsdom`.

## Local

```bash
cp .env.example .env   # ajuste PORTAL_SLUG
npm install
npm run dev
```
