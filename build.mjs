#!/usr/bin/env node
/**
 * Gera o portal estático antes do deploy na Cloudflare.
 *
 * O slug vem de PORTAL_SLUG, nesta ordem de prioridade:
 *   1. variável de build (Settings > Build > Build variables and secrets)
 *   2. .env / .dev.vars local
 *   3. [vars] PORTAL_SLUG do wrangler.toml (valor definido na tela de setup
 *      do botão "Deploy to Cloudflare")
 *
 * Tudo mais (origem dos assets, diretório de saída) tem padrão, então o único
 * dado necessário para publicar um portal é o slug.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const ORIGEM_PADRAO = 'https://institucionais.pages.dev/';

function lerVarDeArquivo(arquivo, nome) {
    if (!fs.existsSync(arquivo)) return '';
    const linha = fs.readFileSync(arquivo, 'utf8').split(/\r?\n/)
        .map((t) => t.trim())
        .find((t) => t && !t.startsWith('#') && t.startsWith(`${nome}=`));
    return linha ? linha.slice(nome.length + 1).trim().replace(/^['"]|['"]$/g, '') : '';
}

function lerVarWrangler(nome) {
    const arquivo = path.join(dir, 'wrangler.toml');
    if (!fs.existsSync(arquivo)) return '';
    let secao = '';
    for (const linha of fs.readFileSync(arquivo, 'utf8').split(/\r?\n/)) {
        const titulo = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(linha);
        if (titulo) {
            secao = titulo[1].trim();
            continue;
        }
        if (secao !== 'vars') continue;
        const atribuicao = new RegExp(`^\\s*${nome}\\s*=\\s*(.+?)\\s*(?:#.*)?$`).exec(linha);
        if (atribuicao) return atribuicao[1].trim().replace(/^['"]|['"]$/g, '');
    }
    return '';
}

const slug = (
    process.env.PORTAL_SLUG
    || lerVarDeArquivo(path.join(dir, '.env'), 'PORTAL_SLUG')
    || lerVarDeArquivo(path.join(dir, '.dev.vars'), 'PORTAL_SLUG')
    || lerVarWrangler('PORTAL_SLUG')
).trim();

if (!slug) {
    throw new Error('PORTAL_SLUG não definido. Informe o slug em wrangler.toml, .env ou nas variáveis de build.');
}

const origem = (
    process.env.PORTAL_ORIGEM
    || lerVarDeArquivo(path.join(dir, '.env'), 'PORTAL_ORIGEM')
    || lerVarDeArquivo(path.join(dir, '.dev.vars'), 'PORTAL_ORIGEM')
    || ORIGEM_PADRAO
).trim().replace(/\/+$/, '') + '/';

const staticDir = path.join(dir, 'static');
fs.mkdirSync(staticDir, { recursive: true });

console.log(`Gerando portal estático: ${slug} (origem: ${origem})`);
execFileSync(process.execPath, [path.join(dir, 'gerar-estatico.mjs'), slug], {
    cwd: dir,
    stdio: 'inherit',
    env: {
        ...process.env,
        PORTAL_SLUG: slug,
        PORTAL_ORIGEM: origem,
        STATIC_DIR: staticDir,
    },
});

if (!fs.existsSync(path.join(staticDir, 'index.html'))) {
    throw new Error('Build falhou: static/index.html não foi gerado.');
}
