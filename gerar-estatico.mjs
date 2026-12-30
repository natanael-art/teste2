#!/usr/bin/env node
/**
 * Gera a versão estática de um portal em /static.
 *
 * O script é autônomo: baixa o index.html e somente os assets que ele declara
 * de PORTAL_ORIGEM (padrão: https://institucionais.pages.dev/), e carrega o
 * conteúdo do portal do Supabase apenas em tempo de build, pré-renderizando com
 * o próprio renderizador do index.html em um DOM jsdom.
 * Cada página é serializada com o HTML já pronto:
 *
 *   static/index.html                   -> home
 *   static/<slug-do-artigo>/index.html  -> um artigo por página
 *   static/assets/...                   -> apenas CSS e JS usados pelas páginas
 *   static/assets/portal-estatico.css   -> CSS do template/tema, separado do HTML
 *   static/assets/estilos-*.css         -> CSS dos blocos ricos, deduplicado
 *
 * A saída estática não contém:
 *   - JSON embutido (nem o objeto do portal, nem data-rb-cfg/configurações do editor)
 *   - módulos JavaScript do editor ou de blocos não usados
 *   - código de download do Supabase, autenticação ou credenciais secretas
 *   - consultas em tempo de build a dados dos blocos (JSON externo/banco)
 *
 * Nenhum asset do repositório do editor é lido do disco: tudo vem da origem
 * pública configurada (inclusive assets/js/portal-estatico.js), mais o script
 * leve de boot dos blocos dinâmicos embutido neste arquivo.
 *
 * Blocos ricos dinâmicos (banco/JSON externo) NÃO têm seus dados baixados no
 * build: o HTML mantém os marcadores data-rb-runtime e a configuração pública
 * necessária, e carrega os runtimes externos para buscar os dados no navegador.
 *
 * Os links internos viram <a href> reais apontando para os arquivos /index.html.
 *
 * Uso:
 *   PORTAL_SLUG=taiobeiras-mg/saude/assistencia-farmaceutica node gerar-estatico.mjs
 *   node gerar-estatico.mjs taiobeiras-mg/saude/assistencia-farmaceutica
 *
 * Variáveis de ambiente (todas opcionais):
 *   PORTAL_SLUG (ou SLUG)               slug do portal
 *   PORTAL_ORIGEM (ou PORTAL_ASSETS_URL) origem do index.html e assets
 *                                       (padrão: https://institucionais.pages.dev/)
 *   PORTAL_SUPABASE_URL / _KEY          credenciais de leitura (padrão: meta tags)
 *   PORTAL_URL_BASE                     base pública para canonical/og:url
 *   PORTAL_LUCIDE_URL                   URL do UMD do Lucide (padrão: a do index)
 *   PORTAL_UI_JS_URL                    URL de assets/js/portal-estatico.js
 *                                       (padrão: PORTAL_ORIGEM + /assets/js/portal-estatico.js)
 *   STATIC_DIR                          diretório de saída (padrão: ./static)
 *   PORTAL_GENERATOR                    valor da meta tag generator
 *
 * Dependência de build (não necessária para servir /static):
 *   npm install   -> jsdom
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ENV = process.env;

const ORIGEM_PADRAO = 'https://institucionais.pages.dev/';
const SLUG_PADRAO = 'taiobeiras-mg/saude/assistencia-farmaceutica';
const GENERATOR_PADRAO = 'editor-de-portais-estatico';
const CSS_PORTAL = 'assets/portal-estatico.css';
const CSS_BLOCOS = /^assets\/estilos-[a-f0-9]{10}\.css$/;
const JS_UI = 'assets/js/portal-estatico.js';
const JS_CONFIG = 'assets/js/portal-estatico-config.js';
const JS_RUNTIMES = 'assets/js/portal-estatico-runtimes.js';
const JS_LUCIDE = 'assets/js/lucide.min.js';
// Atributos JSON usados pelos runtimes para consultar banco/JSON externo.
// Não são configuração do editor: precisam permanecer no HTML estático.
const RUNTIME_JSON_ATTRS = new Set([
    'data-cgm', 'data-cgpal', 'data-pgm', 'data-pgpal', 'data-compkeys',
    'data-compmap', 'data-static', 'data-rbdd-m', 'data-rbdd-p',
    'data-rb-chart-cfg', 'data-org-cfg', 'data-dcols', 'data-dmap',
    'data-df', 'data-params',
]);

// Script de boot exclusivo da saída estática (a origem pública não o serve).
// Embutido para que este arquivo possa rodar sozinho em outro repositório.
const BOOT_JS = [
    "/* Ativa os blocos ricos dinâmicos no portal estático.",
    " * Os dados (banco ou JSON externo) são buscados pelo navegador, via runtimes,",
    " * usando a configuração pública carregada antes deste arquivo.",
    " */",
    "(function () {",
    "    'use strict';",
    "",
    "    function iniciar() {",
    "        if (typeof window.blocoRicoIniciarRuntimes === 'function') {",
    "            window.blocoRicoIniciarRuntimes(document);",
    "        }",
    "    }",
    "",
    "    if (document.readyState === 'loading') {",
    "        document.addEventListener('DOMContentLoaded', iniciar);",
    "    } else {",
    "        iniciar();",
    "    }",
    "})();"
].join("\n");

let JSDOM, VirtualConsole;
try {
    ({ JSDOM, VirtualConsole } = require('jsdom'));
} catch {
    console.error('Dependência de build ausente: jsdom. Execute "npm install" antes de gerar o estático.');
    process.exit(1);
}

function lerMeta(html, nome) {
    const match = html.match(new RegExp(`<meta\\s+name="${nome}"\\s+content="([^"]*)"`, 'i'));
    return match ? match[1].trim() : '';
}

/** Baixa um asset da origem, rejeitando o fallback HTML de SPA/404. */
async function baixarTexto(url, descricao) {
    const resposta = await fetch(url);
    if (!resposta.ok) throw new Error(`Erro ao baixar ${descricao} (${url}, HTTP ${resposta.status}).`);
    const tipo = resposta.headers.get('content-type') || '';
    const texto = await resposta.text();
    if (/text\/html/i.test(tipo) || /^\s*<!doctype html/i.test(texto)) {
        throw new Error(`${descricao} não encontrado em ${url} (a origem retornou HTML).`);
    }
    return texto;
}

function listaDeStrings(trecho) {
    return [...trecho.matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
}

/**
 * Baixa o index.html da origem e descobre somente os assets que ele declara:
 * folhas de estilo e runtimes carregados via document.write, o UMD do Lucide e
 * assets/js/portal-estatico.js (ou PORTAL_UI_JS_URL). O mapa tipo -> runtime é
 * lido das chamadas blocoRicoRegistrarRuntime nos próprios arquivos baixados,
 * sem depender de caminhos locais do editor.
 */
async function carregarOrigem(origem) {
    const indexUrl = new URL('index.html', origem);
    const resposta = await fetch(indexUrl);
    if (!resposta.ok) throw new Error(`Erro ao baixar ${indexUrl} (HTTP ${resposta.status}).`);
    const template = await resposta.text();
    if (!/^\s*<!doctype html/i.test(template)) throw new Error(`index.html inválido em ${indexUrl}.`);

    const scripts = [...template.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
    const blocoCss = scripts.find((s) => /document\.write\(['"]<(?:link|script)/.test(s) && /<link/.test(s));
    const blocoRuntimes = scripts.find((s) => /document\.write\(['"]<(?:link|script)/.test(s) && /<script/.test(s));
    const css = listaDeStrings(blocoCss?.match(/\[([\s\S]*?)\]\.forEach/)?.[1] || '')
        .map((f) => `assets/${f.replace(/^\/+/, '')}`);
    // Os caminhos de runtime são relativos a __portalAssetBase ('assets/').
    const runtimes = listaDeStrings(blocoRuntimes?.match(/var\s+arquivos\s*=\s*\[([\s\S]*?)\]/)?.[1] || '')
        .map((f) => `assets/${f.replace(/^\/+/, '')}`);
    if (!css.length || !runtimes.length) {
        throw new Error('Não foi possível descobrir CSS/runtimes no index.html da origem.');
    }
    const lucideMatch = template.match(/<script[^>]+src="(https?:\/\/[^"]*lucide[^"]*\.js)"/i);
    const lucideUrl = ENV.PORTAL_LUCIDE_URL || lucideMatch?.[1] || '';
    if (!lucideUrl) throw new Error('CDN do Lucide não encontrada no index.html da origem.');

    const baixados = new Map();
    for (const rel of [...css, ...runtimes]) {
        baixados.set(rel, await baixarTexto(new URL(rel, origem), rel));
    }
    baixados.set(JS_LUCIDE, await baixarTexto(lucideUrl, 'Lucide UMD'));
    const uiUrl = ENV.PORTAL_UI_JS_URL
        ? new URL(ENV.PORTAL_UI_JS_URL)
        : new URL(JS_UI, origem);
    baixados.set(JS_UI, await baixarTexto(uiUrl, JS_UI));

    const runtimesPorTipo = {};
    for (const rel of runtimes) {
        for (const m of baixados.get(rel).matchAll(/blocoRicoRegistrarRuntime\(\s*['"]([^'"]+)['"]/g)) {
            runtimesPorTipo[m[1]] = [rel];
        }
    }
    return { template, css, runtimes, runtimesPorTipo, baixados, lucideUmd: baixados.get(JS_LUCIDE) };
}

function normalizarTexto(valor) {
    return String(valor ?? '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase();
}

function slugify(valor) {
    return normalizarTexto(valor)
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80) || 'artigo';
}

function hashCurto(valor) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < valor.length; i++) {
        hash ^= valor.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(36).padStart(6, '0').slice(0, 6);
}

// Espelha os filtros de publicação de processPortal (index.html).
function textoSimples(valor) {
    return typeof valor === 'string' ? valor : '';
}

function eRascunho(secao) {
    if (secao.rascunho === true || secao.draft === true) return true;
    return ['rascunho', 'draft'].includes(textoSimples(secao.status).trim().toLowerCase());
}

function eAtalho(secao) {
    const tipo = textoSimples(secao.tipo).trim().toLowerCase();
    if (tipo === 'atalho' || tipo === 'fluxo') return true;
    const salvo = (secao.atalho && typeof secao.atalho === 'object')
        ? secao.atalho
        : ((secao.fluxo && typeof secao.fluxo === 'object') ? secao.fluxo : {});
    const opcoes = Array.isArray(salvo.opcoes) ? salvo.opcoes
        : (Array.isArray(secao.opcoes) ? secao.opcoes : []);
    return opcoes.length > 0;
}

function eModeloOuComponente(secao) {
    const tipo = textoSimples(secao.tipo).trim().toLowerCase();
    return ['modelo', 'template', 'componente', 'component'].includes(tipo);
}

function artigosPublicados(portal) {
    const hoje = new Date();
    hoje.setHours(0, 0, 0, 0);
    return (Array.isArray(portal.secoes) ? portal.secoes : [])
        .filter((secao) => secao && typeof secao === 'object')
        .filter((secao) => !eRascunho(secao) && !eAtalho(secao) && !eModeloOuComponente(secao))
        .filter((secao) => secao.visivel !== false)
        .filter((secao) => {
            const data = textoSimples(secao.publicado).split('T')[0];
            if (!data) return true;
            const publicado = new Date(`${data}T00:00:00`);
            return !Number.isNaN(publicado.getTime()) && publicado <= hoje;
        });
}

function caminhoDoArtigo(secao, usados) {
    const sufixoDoId = String(secao.id || '').match(/[-_]([a-z0-9]{4,10})$/i)?.[1]
        || hashCurto(String(secao.id || secao.titulo || ''));
    const base = `${slugify(secao.titulo || secao.id || 'artigo')}-${sufixoDoId}`;
    let nome = base;
    let tentativa = 2;
    while (usados.has(nome)) nome = `${base}-${tentativa++}`;
    usados.add(nome);
    return `${nome}/index.html`;
}

async function buscarTabela(baseUrl, apiKey, tabela, slug) {
    const url = new URL(`${baseUrl}/rest/v1/${tabela}`);
    url.searchParams.set('slug', `eq.${slug}`);
    url.searchParams.set('limit', '1');

    const resposta = await fetch(url, {
        headers: {
            apikey: apiKey,
            Authorization: `Bearer ${apiKey}`,
        },
    });
    if (!resposta.ok) {
        throw new Error(`Erro ao consultar ${tabela} (HTTP ${resposta.status}): ${await resposta.text()}`);
    }
    return resposta.json();
}

/**
 * Prepara o index.html para o build removendo apenas o que pertence ao portal
 * dinâmico: boot de assets, CDN do Lucide, carregadores document.write e o
 * módulo de download/autenticação. Mantém o CSS e os módulos de renderização
 * intactos para que a pré-renderização use exatamente o mesmo código do editor.
 * As folhas de estilo externas são adicionadas ao estatizar cada página.
 *
 * Os dados do portal NÃO são injetados no HTML: são passados ao window do DOM
 * de build via beforeParse (memória), nunca serializados na saída.
 */
function montarCascaBuild(template) {
    const dom = new JSDOM(template);
    const doc = dom.window.document;

    doc.querySelectorAll('meta[name="portal-supabase-url"], meta[name="portal-supabase-key"]')
        .forEach((el) => el.remove());

    doc.querySelectorAll('script').forEach((el) => {
        const texto = el.textContent || '';
        const src = el.getAttribute('src') || '';
        const modulo = el.getAttribute('data-portal-modulo') || '';
        if (modulo === 'portal-acesso'
            || /unpkg\.com\/lucide/i.test(src)
            || /__portalLocal|__portalAssetBase/.test(texto)
            || /document\.write\(['"]<(link|script)/.test(texto)) {
            el.remove();
            return;
        }
        // Em versões monolíticas do index.html (sem módulos), remove apenas o
        // boot que consulta o Supabase; o build chama processPortal diretamente.
        if (!modulo && /\n\s*\(async \(\) => \{/.test(texto)) {
            el.textContent = texto.replace(/\n\s*\(async \(\) => \{[\s\S]*$/, '');
        }
    });

    removerComentarios(doc, dom.window.NodeFilter.SHOW_COMMENT,
        /supabase|assets locais|lucide|runtimes dos blocos|chave é|__portal/i);

    // Instrumentação apenas no DOM de build: captura o destino de cada
    // tornarInterativo no momento em que o renderizador cria o elemento.
    // O callback é invocado só quando seu corpo chama handleLinks /
    // sectionProtocolHandle, sem efeitos colaterais de UI. Este script nunca
    // é gravado na saída estática.
    const instrumentacao = doc.createElement('script');
    instrumentacao.textContent = `
        // Index mais antigos não têm o resolvedor de rotas estáticas; injeta
        // apenas no DOM de build para mapear os links internos.
        if (typeof destinoLinkEstatico !== 'function') {
            window.caminhoEstatico = function (caminho) {
                return (estatico && estatico.article ? '../' : '') + (caminho || '');
            };
            let __indiceRotasEstatico = null;
            window.destinoLinkEstatico = function (uri) {
                if (!estatico) return null;
                const texto = String(uri).trim();
                const rotas = estatico.rotas || {};
                // Indexa "%3F" e "?" literal para aceitar IDs vindos de URL,
                // de onclick do JSON e de links de menu.
                if (!__indiceRotasEstatico) {
                    __indiceRotasEstatico = {};
                    Object.keys(rotas).forEach(function (chave) {
                        __indiceRotasEstatico[chave] = rotas[chave];
                        try {
                            const decodificada = decodeURIComponent(chave);
                            if (decodificada !== chave
                                && !Object.prototype.hasOwnProperty.call(__indiceRotasEstatico, decodificada)) {
                                __indiceRotasEstatico[decodificada] = rotas[chave];
                            }
                        } catch (e) { /* mantém a chave original */ }
                    });
                }
                const indiceRotas = __indiceRotasEstatico;
                if (/^sections:\\/\\//i.test(texto)) {
                    const [semHash, ...partesHash] = texto.slice('sections://'.length).split('#');
                    const hash = partesHash.length ? '#' + partesHash.join('#') : '';
                    if (Object.prototype.hasOwnProperty.call(indiceRotas, semHash)) {
                        return caminhoEstatico(indiceRotas[semHash]) + hash;
                    }
                    const partes = semHash.split('?');
                    for (let i = partes.length; i >= 1; i--) {
                        const id = partes.slice(0, i).join('?');
                        if (Object.prototype.hasOwnProperty.call(indiceRotas, id)) {
                            const query = partes.slice(i).join('?');
                            return caminhoEstatico(indiceRotas[id]) + (query ? '?' + query : '') + hash;
                        }
                    }
                    return semHash ? null : (caminhoEstatico(estatico.home || '') + hash);
                }
                if (texto.startsWith('?') || /^article=/i.test(texto)) {
                    const comInterrogacao = texto.startsWith('?');
                    const params = new URLSearchParams(comInterrogacao ? texto.slice(1) : texto);
                    const artigo = params.get('article');
                    if (artigo && Object.prototype.hasOwnProperty.call(indiceRotas, artigo)) {
                        params.delete('article');
                        const query = params.toString();
                        return caminhoEstatico(indiceRotas[artigo]) + (query ? '?' + query : '');
                    }
                    return caminhoEstatico(estatico.home || '') + (comInterrogacao ? texto : '?' + texto);
                }
                const slugLimpo = String(estatico.slug || '').replace(/^\\/+|\\/+$/g, '');
                if (texto === '/' || texto === './' || /^\\.?\\/?index\\.html?$/i.test(texto)
                    || (slugLimpo && (texto === '/' + slugLimpo || texto === '/' + slugLimpo + '/'
                        || texto === slugLimpo))) {
                    return caminhoEstatico(estatico.home || '');
                }
                if (!/^([a-z][a-z0-9+.-]*:|\\/\\/|\\/|#)/i.test(texto)
                    && !/(^|\\/)\\.\\.(\\/|$)/.test(texto)) {
                    return caminhoEstatico('') + texto;
                }
                return null;
            };
        }
        window.__mapaAcoes = new Map();
        window.__uriCapturada = null;
        handleLinks = function (uri) { window.__uriCapturada = String(uri || ""); };
        sectionProtocolHandle = function (uri) { window.__uriCapturada = String(uri || ""); };
        const __tornarInterativoOriginal = tornarInterativo;
        tornarInterativo = function (elemento, aoAtivar, rotulo) {
            const corpo = typeof aoAtivar === "function" ? aoAtivar.toString() : "";
            if (/handleLinks\\(|sectionProtocolHandle\\(/.test(corpo)) {
                window.__uriCapturada = null;
                try { aoAtivar(); } catch (e) { /* ignora */ }
                if (window.__uriCapturada) window.__mapaAcoes.set(elemento, window.__uriCapturada);
            }
            return __tornarInterativoOriginal(elemento, aoAtivar, rotulo);
        };
    `;
    doc.body.appendChild(instrumentacao);

    const casca = `<!DOCTYPE html>\n${doc.documentElement.outerHTML}\n`;
    dom.window.close();

    for (const trecho of [
        'data-portal-modulo="portal-acesso"',
        'meta name="portal-supabase-',
        'unpkg.com/lucide',
        'document.write',
    ]) {
        if (casca.includes(trecho)) {
            throw new Error(`Falha ao preparar casca de build: restou "${trecho}".`);
        }
    }
    return casca;
}

function removerComentarios(doc, filtro, padrao) {
    const walker = doc.createTreeWalker(doc, filtro);
    const encontrados = [];
    while (walker.nextNode()) {
        if (padrao.test(walker.currentNode.nodeValue || '')) encontrados.push(walker.currentNode);
    }
    encontrados.forEach((no) => no.remove());
}

function criarDomRender(casca, urlBase, buildData, lucideUmd) {
    const erros = [];
    const consoleVirtual = new VirtualConsole();
    consoleVirtual.on('jsdomError', (e) => erros.push(e.message));

    const dom = new JSDOM(casca, {
        url: urlBase,
        runScripts: 'dangerously',
        virtualConsole: consoleVirtual,
        beforeParse(window) {
            // Dados apenas em memória no DOM de build; nunca no HTML gerado.
            window.__portalBuild = buildData;
            window.fetch = async () => { throw new Error('Fetch bloqueado no build estático'); };
            // Ícones são resolvidos localmente e serializados como SVG inline.
            window.eval(lucideUmd);
        },
    });

    if (erros.length) throw new Error(`Erro ao carregar renderizador: ${erros.join(' | ')}`);
    return dom;
}

/**
 * Marca no DOM de build, com um atributo temporário, o destino estático de
 * cada elemento cujo callback chama handleLinks/sectionProtocolHandle. O
 * atributo é consumido e removido ao estatizar o HTML, sem jamais aparecer
 * na saída.
 */
/** Tenta também a forma codificada de sections:// (IDs com "?" literal). */
function destinoEstaticoDoBuild(w, uri) {
    let destino = w.destinoLinkEstatico(uri);
    if (destino === null || destino === undefined) {
        const alternativa = String(uri || '').replace(/^sections:\/\/([^?#]*)/i,
            (_, id) => 'sections://' + id.replace(/\?/g, '%3F'));
        if (alternativa !== uri) destino = w.destinoLinkEstatico(alternativa);
    }
    return destino;
}

function marcarLinksRenderizados(w) {
    w.eval('estatico.article = "";');
    let total = 0;
    for (const [el, uri] of w.__mapaAcoes || []) {
        if (!el.isConnected) continue;
        const destino = destinoEstaticoDoBuild(w, uri);
        const alvo = destino !== null && destino !== undefined
            ? String(destino)
            : (/^(https?:\/\/|mailto:|tel:)/i.test(String(uri || '')) ? String(uri) : null);
        if (!alvo) continue;
        el.setAttribute('data-static-destino', alvo);
        total++;
    }
    return total;
}

/** Só mantém onclick do JSON que apenas delega navegação ao handleLinks. */
function eOnclickSeguro(valor) {
    return /handleLinks\s*\(|sectionProtocolHandle\s*\(/i.test(valor)
        && !/fetch\s*\(|XMLHttpRequest|localStorage|sessionStorage|document\.cookie|\beval\s*\(|new\s+Function\s*\(|apikey|Authorization|access_token|refresh_token|__portalBuild/i.test(valor);
}

function eValorJson(valor) {
    const texto = String(valor ?? '').trim();
    if (!/^[\[{]/.test(texto) || !/[\]}]$/.test(texto)) return false;
    try {
        JSON.parse(texto);
        return true;
    } catch {
        return false;
    }
}

/**
 * Transforma o HTML já renderizado em uma página estática: remove scripts do
 * editor, JSON editorial, credenciais e links de download/autenticação, troca
 * ações internas por <a href> navegáveis e mantém os marcadores dos blocos
 * dinâmicos para que busquem dados externos no navegador.
 */
function estatizarPagina(htmlRenderizado, {
    prefixo,
    articleId,
    artigos,
    resolverUri,
    rotaAtual,
    urlBase,
    urlPublicaBase,
    generator,
    cssBase,
    runtimes,
    runtimesPorTipo,
}) {
    const dom = new JSDOM(htmlRenderizado, {
        url: urlBase,
        runScripts: 'outside-only',
    });
    const doc = dom.window.document;
    const assetsUsados = new Set([...cssBase, JS_CONFIG, JS_UI]);
    const convertidos = new Set();

    const prefixar = (destino) => {
        if (!destino) return null;
        if (/^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(destino)) return destino;
        return prefixo + destino.replace(/^\/+/, '');
    };

    function uriDeAcao(el) {
        if (el.dataset.link) return el.dataset.link;
        const onclick = el.getAttribute('onclick') || '';
        const match = /handleLinks\(\s*(['"])((?:\\.|(?!\1).)*)\1/i.exec(onclick)
            || /sectionProtocolHandle\(\s*(['"])((?:\\.|(?!\1).)*)\1/i.exec(onclick);
        return match ? match[2].replace(/\\(['"])/g, '$1') : null;
    }

    /** Troca um elemento acionável por um <a href> equivalente no estático. */
    function tornarLink(el, href, cssPadrao) {
        if (!el.isConnected || convertidos.has(el)) return null;
        el.removeAttribute('data-static-destino');
        if (el.classList.contains('menu-item')) {
            const alvo = el.querySelector('a');
            if (alvo) {
                alvo.setAttribute('href', href);
                alvo.removeAttribute('onclick');
            }
            el.removeAttribute('data-link');
            el.removeAttribute('onclick');
            convertidos.add(el);
            return alvo || null;
        }
        if (el.tagName === 'A') {
            el.setAttribute('href', href);
            el.removeAttribute('onclick');
            convertidos.add(el);
            return el;
        }
        // Não cria <a> aninhado quando o conteúdo já possui um link.
        const interna = el.querySelector('a[href]');
        if (interna) {
            interna.setAttribute('href', href);
            interna.removeAttribute('onclick');
            el.removeAttribute('data-link');
            el.removeAttribute('onclick');
            convertidos.add(el);
            return interna;
        }
        const link = doc.createElement('a');
        link.className = 'link-bloco';
        link.setAttribute('href', href);
        link.style.cssText = cssPadrao
            || (el.tagName.toLowerCase() === 'card-box'
                ? 'display:flex;flex-direction:column;align-items:stretch;flex:1 1 auto;min-height:0;padding:0 !important;color:inherit;text-decoration:none;'
                : 'display:flex;align-items:center;gap:8px;width:100%;padding:0 !important;color:inherit;text-decoration:none;');
        if (el.getAttribute('aria-label')) link.setAttribute('aria-label', el.getAttribute('aria-label'));
        while (el.firstChild) link.appendChild(el.firstChild);
        el.appendChild(link);
        el.removeAttribute('role');
        el.removeAttribute('tabindex');
        el.removeAttribute('data-link');
        el.removeAttribute('onclick');
        convertidos.add(el);
        return link;
    }

    // --- Limpeza de runtime do editor, JSON editorial e credenciais ---
    // Os marcadores img[data-rb-runtime] ficam: são eles que acionam os
    // runtimes no navegador para buscar os dados de fora em tempo de execução.
    doc.querySelectorAll('script, noscript, dialog[data-solicitacao-acesso], .sk-csv, [data-acao="libras"]')
        .forEach((el) => el.remove());
    doc.querySelectorAll('#portal-carregando, #header-logout-wrap').forEach((el) => el.remove());
    doc.querySelectorAll('meta[name^="portal-supabase-"], meta[name="portal-estatico-artigo"]')
        .forEach((el) => el.remove());
    removerComentarios(doc, dom.window.NodeFilter.SHOW_COMMENT,
        /supabase|assets locais|lucide|runtimes dos blocos|chave é|__portal|generator/i);

    // Remove handlers do editor e configuração editorial (data-rb-cfg,
    // data-rb-type). Preserva onclick do JSON que chama handleLinks, pois
    // portal-estatico.js fornece handleLinks no navegador, e preserva URLs e
    // parâmetros JSON necessários aos runtimes dos blocos.
    doc.querySelectorAll('*').forEach((el) => {
        for (const attr of [...el.attributes]) {
            const nome = attr.name.toLowerCase();
            const handlerSeguro = nome === 'onclick' && eOnclickSeguro(attr.value);
            if ((/^on/i.test(nome) && !handlerSeguro)
                || nome === 'data-rb-cfg'
                || nome === 'data-rb-type'
                || nome === 'data-rb-optout'
                || nome === 'data-rb-runtime-iniciado'
                || (eValorJson(attr.value) && !RUNTIME_JSON_ATTRS.has(nome))) {
                el.removeAttribute(attr.name);
            }
        }
    });

    doc.body.classList.add('portal-pronto');
    doc.getElementById('conteudo-principal')?.setAttribute('aria-busy', 'false');

    const generatorMeta = doc.querySelector('meta[name="generator"]');
    if (generatorMeta) generatorMeta.setAttribute('content', generator);
    else {
        const meta = doc.createElement('meta');
        meta.name = 'generator';
        meta.content = generator;
        doc.head.appendChild(meta);
    }
    if (prefixo) {
        const prefixoMeta = doc.createElement('meta');
        prefixoMeta.name = 'portal-estatico-prefixo';
        prefixoMeta.content = prefixo;
        doc.head.appendChild(prefixoMeta);
    }

    // --- Link de "Quero um portal assim" (download/autenticação) ---
    doc.querySelectorAll('a[href]').forEach((el) => {
        if (/^\/(acesso|auth|login)(\?|#|\/|$)/i.test(el.getAttribute('href') || '')) {
            const pai = el.closest('#rodape-quero');
            el.remove();
            if (pai && !pai.querySelector('a')) pai.remove();
        }
    });

    // --- Cabeçalho: links reais para a home e para a página anterior ---
    for (const seletor of ['#header-logo-area', '#nav-home']) {
        const el = doc.querySelector(seletor);
        if (el) el.setAttribute('href', `${prefixo}index.html`);
    }
    const navCategorias = doc.querySelector('#nav-categorias');
    if (navCategorias) navCategorias.setAttribute('href', `${prefixo}index.html#categorias-portal`);

    const botaoVoltar = doc.querySelector('#header-back-btn');
    if (articleId && botaoVoltar && !botaoVoltar.hidden) {
        const link = doc.createElement('a');
        for (const attr of [...botaoVoltar.attributes]) {
            if (attr.name !== 'type') link.setAttribute(attr.name, attr.value);
        }
        link.setAttribute('href', `${prefixo}index.html`);
        botaoVoltar.replaceWith(link);
    } else if (!articleId && botaoVoltar) {
        botaoVoltar.remove();
    }

    // --- Conteúdo principal: só o artigo desta página (ou a home) ---
    const principal = doc.getElementById('conteudo-principal');
    if (articleId) {
        const artigo = principal && [...principal.querySelectorAll(':scope > article')]
            .find((el) => el.id === articleId);
        if (!artigo) throw new Error(`Artigo não renderizado no DOM: ${articleId}`);
        principal.querySelectorAll(':scope > article').forEach((el) => {
            if (el !== artigo) el.remove();
        });
        principal.querySelectorAll(':scope > div, :scope > list-box, :scope > middle-box, :scope > hr')
            .forEach((el) => el.remove());
        artigo.style.removeProperty('display');
    } else {
        principal?.querySelectorAll(':scope > article').forEach((el) => el.remove());
        // Sem paginação JS: todos os itens da lista ficam visíveis de uma vez.
        doc.querySelectorAll('#secoes-portal > list-item[data-pagina]').forEach((el) => {
            el.style.removeProperty('display');
        });
        doc.getElementById('paginador')?.remove();
    }

    // Elementos interativos criados por tornarInterativo / renderizarMenuPortal
    // guardam o callback em .onclick (propriedade JS, não serializada). Usamos
    // o mapa descoberto no DOM de build, aplicado pelos caminhos do documento.
    for (const el of [...doc.querySelectorAll('[data-static-destino]')]) {
        const destino = el.getAttribute('data-static-destino');
        el.removeAttribute('data-static-destino');
        const href = prefixar(destino);
        if (href) tornarLink(el, href);
    }

    // Fallback para links declarados por atributo (data-link / role="button").
    doc.querySelectorAll('[data-link], [role="button"][tabindex]').forEach((el) => {
        const uri = uriDeAcao(el);
        const destino = uri ? resolverUri(uri) : null;
        if (destino === null || destino === undefined) return;
        const href = prefixar(destino);
        if (!href) return;
        const alvo = tornarLink(el, href, 'display:flex;align-items:center;gap:8px;width:100%;color:inherit;text-decoration:none;');
        if (el.getAttribute('aria-label')?.startsWith('Abrir artigo:')) {
            const rotulo = el.getAttribute('aria-label').slice('Abrir artigo:'.length).trim();
            const titulosIguais = artigos.filter((a) => (a.titulo || a.id) === rotulo);
            // links de paginação/índice usam a ordem dos itens na home
            if (titulosIguais.length === 1 && alvo) alvo.setAttribute('data-artigo-id', titulosIguais[0].id);
        }
    });

    // Botão "Voltar" dentro do artigo (quando não foi movido para o cabeçalho).
    const backArtigo = doc.querySelector('.art-back-btn');
    if (backArtigo) {
        const link = doc.createElement('a');
        link.className = 'art-back-btn';
        link.setAttribute('href', `${prefixo}index.html`);
        link.setAttribute('aria-label', 'Voltar para a lista de publicações');
        while (backArtigo.firstChild) link.appendChild(backArtigo.firstChild);
        backArtigo.replaceWith(link);
    }

    // Todos os hrefs restantes (texto rico, contatos, redes sociais, favicon).
    doc.querySelectorAll('a[href]').forEach((el) => {
        const original = el.getAttribute('href');
        if (!original) return;
        const resolvido = resolverUri(original);
        if (resolvido !== null) {
            el.setAttribute('href', prefixar(resolvido));
        } else if (/^sections:\/\//i.test(original)) {
            el.removeAttribute('href');
        }
    });

    // Caminhos de assets e de canonical/og:url.
    for (const el of doc.querySelectorAll('link[href], img[src], source[src], script[src]')) {
        const attr = el.hasAttribute('href') ? 'href' : 'src';
        const valor = el.getAttribute(attr) || '';
        if (/^(assets\/|\.?\/?assets\/)/i.test(valor)) {
            el.setAttribute(attr, `${prefixo}assets/${valor.replace(/^\.?\/?assets\//i, '')}`);
        } else if (/^\/?index\.html?$/i.test(valor)) {
            el.setAttribute(attr, `${prefixo}index.html`);
        }
    }

    if (!urlPublicaBase) {
        // Sem base pública configurada, canonical/og:url apontam para o arquivo
        // estático correspondente (sem vazar o slug nem o host do build).
        const canonico = `${prefixo}${rotaAtual}`;
        for (const el of doc.querySelectorAll('link[rel="canonical"], meta[property="og:url"]')) {
            const attr = el.tagName === 'LINK' ? 'href' : 'content';
            el.setAttribute(attr, canonico);
        }
    }

    // --- CSS separado do HTML: comum (template + tema) e estilos dos blocos ---
    // O <style> do template, o estilo dinâmico do tema e a regra dos links
    // convertidos são idênticos em todas as páginas e vão para um arquivo
    // compartilhado, na mesma ordem de cascata. Os estilos gerados pelos blocos
    // ricos variam por página e viram um arquivo deduplicado pelo conteúdo.
    const cssComum = [...doc.head.querySelectorAll('style')]
        .map((el) => (el.textContent || '').trim())
        .filter(Boolean);
    cssComum.push('a.link-bloco > * { padding: 4px; }');
    const cssPortal = `${cssComum.join('\n\n')}\n`;

    const linkCssPortal = doc.createElement('link');
    linkCssPortal.rel = 'stylesheet';
    linkCssPortal.href = `${prefixo}${CSS_PORTAL}`;
    const primeiroEstilo = doc.head.querySelector('style');
    if (primeiroEstilo) doc.head.insertBefore(linkCssPortal, primeiroEstilo);
    else doc.head.appendChild(linkCssPortal);
    for (const css of [...cssBase].reverse()) {
        const link = doc.createElement('link');
        link.rel = 'stylesheet';
        link.href = `${prefixo}${css}`;
        doc.head.insertBefore(link, linkCssPortal);
    }
    doc.head.querySelectorAll('style').forEach((el) => el.remove());

    const cssExtras = {};
    const estilosBlocos = [...doc.querySelectorAll('style')]
        .map((el) => (el.textContent || '').trim())
        .filter(Boolean)
        .join('\n\n');
    if (estilosBlocos) {
        const hash = crypto.createHash('sha256').update(estilosBlocos).digest('hex').slice(0, 10);
        const rel = `assets/estilos-${hash}.css`;
        cssExtras[rel] = `${estilosBlocos}\n`;
        const link = doc.createElement('link');
        link.rel = 'stylesheet';
        link.href = `${prefixo}${rel}`;
        doc.head.appendChild(link);
        doc.querySelectorAll('style').forEach((el) => el.remove());
    }

    // --- Scripts estáticos: UI leve + runtimes só dos blocos presentes ---
    const tipos = new Set([...doc.querySelectorAll('[data-rb-runtime]')]
        .map((el) => el.getAttribute('data-rb-runtime')));
    const scriptsEstaticos = [JS_CONFIG, JS_UI];
    if (tipos.size > 0) {
        const common = runtimes.find((r) => /(?:^|\/)runtime-common\.js$/.test(r));
        if (!common) throw new Error('runtime-common.js não encontrado entre os assets da origem.');
        // Lucide local para os ícones injetados pelos blocos em tempo de execução.
        scriptsEstaticos.push(JS_LUCIDE, common);
        for (const tipo of tipos) {
            const arquivos = runtimesPorTipo[tipo];
            if (!arquivos) throw new Error(`Runtime de bloco não suportado no estático: ${tipo}`);
            if (tipo === 'chart') {
                const dep = runtimes.find((r) => /(?:^|\/)chart-render\.js$/.test(r));
                if (dep) scriptsEstaticos.push(dep);
            }
            scriptsEstaticos.push(...arquivos);
        }
        if (doc.querySelector('.rb-orgchart')) {
            const org = runtimes.find((r) => /(?:^|\/)runtime-orgchart\.js$/.test(r));
            if (org) scriptsEstaticos.push(org);
        }
        scriptsEstaticos.push(JS_RUNTIMES);
    }
    for (const arquivo of scriptsEstaticos) {
        const script = doc.createElement('script');
        script.defer = true;
        script.src = `${prefixo}${arquivo}`;
        doc.head.appendChild(script);
    }

    // Todos os ícones já foram convertidos para SVG inline no build.
    const semConversao = doc.querySelectorAll('i[data-lucide]').length;
    if (semConversao > 0) {
        throw new Error(`${semConversao} ícone(s) Lucide não pré-renderizado(s).`);
    }

    // Registra assets locais efetivamente referenciados por esta página.
    doc.querySelectorAll('[href], [src]').forEach((el) => {
        for (const attr of ['href', 'src']) {
            const valor = el.getAttribute(attr) || '';
            const rel = valor.replace(/^\.\.\//, '');
            if (/^assets\/[a-zA-Z0-9_./-]+$/.test(rel)) assetsUsados.add(rel);
        }
    });

    const html = `<!DOCTYPE html>\n${doc.documentElement.outerHTML}\n`;
    dom.window.close();
    return { html, assetsUsados, cssPortal, cssExtras };
}

/** Grava somente os assets referenciados, a partir do baixado ou do gerado. */
function escreverAssets(relativos, baixados, gerados, outDir) {
    for (const rel of relativos) {
        const partes = rel.split('/');
        if (partes[0] !== 'assets' || partes.some((p) => p === '.' || p === '..' || !p)) {
            throw new Error(`Caminho de asset inválido: ${rel}`);
        }
        const conteudo = gerados.has(rel) ? gerados.get(rel) : baixados.get(rel);
        if (conteudo === undefined) throw new Error(`Asset não disponível para a saída: ${rel}`);
        const dst = path.join(outDir, rel);
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.writeFileSync(dst, conteudo, 'utf8');
    }
}

/** Configuração pública de leitura para os runtimes e handleLinks no navegador. */
function gerarConfigJs(portal, slug, rotas) {
    const integracao = portal.integracao || {};
    let api = String(integracao.dbApi || integracao.api || '').trim();
    if (/^sb_secret_/i.test(api)) api = ''; // nunca publicar chave secreta
    const cfg = {
        url: String(integracao.url || '').replace(/\/+$/, ''),
        api,
    };
    return `/* Configuração pública de leitura do portal estático (somente dados públicos). */\n`
        + `window.__portalEstaticoIntegracao = ${JSON.stringify(cfg, null, 2)};\n`
        + `window.__portalEstaticoRotas = ${JSON.stringify({ slug, home: 'index.html', rotas }, null, 2)};\n`
        + `function obterApiUrl() { return window.__portalEstaticoIntegracao.url; }\n`
        + `function obterApiKey() { return window.__portalEstaticoIntegracao.api; }\n`
        + `function obterAccessToken() { return window.__portalEstaticoIntegracao.api; }\n`;
}

function listarArquivos(dir, base = dir) {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entrada) => {
        const abs = path.join(dir, entrada.name);
        return entrada.isDirectory() ? listarArquivos(abs, base) : [path.relative(base, abs)];
    });
}

/** Garante que nenhum dado, credencial, runtime ou link quebrado escape na saída. */
function validarSaida(outDir) {
    const proibidoHtml = [
        /__portalBuild|portal-supabase-|portal-acesso|baixarPortal|obterAccessToken/i,
        /apikey|Authorization|access_token|refresh_token/i,
        /data-rb-cfg|data-rb-type|data-static-destino/i,
        /\/acesso(\?|"|'|$)|unpkg\.com\/lucide|<noscript/i,
    ];
    // Runtimes e a configuração pública podem citar Supabase/headers de leitura;
    // o que não pode entrar no estático é código de login/download do editor.
    const proibidoAsset = /baixarPortal|__portalBuild|portal-supabase-|portal-acesso|obterRefreshToken/i;
    const permitidoScript = /<script[^>]*src="(?:\.\.\/)?assets\/js\/(?:portal-estatico(?:-config|-runtimes)?\.js|lucide\.min\.js|rich-blocks\/[a-z0-9-]+\.js)"[^>]*>/gi;

    const arquivos = listarArquivos(outDir);
    for (const rel of arquivos) {
        const conteudo = fs.readFileSync(path.join(outDir, rel), 'utf8');
        if (rel.endsWith('.html')) {
            const semUi = conteudo.replace(permitidoScript, '');
            if (/<script/i.test(semUi)) throw new Error(`Script inesperado em ${rel}.`);
            if (/<style\b/i.test(conteudo)) throw new Error(`CSS inline encontrado em ${rel}.`);
            for (const m of conteudo.matchAll(/<[a-z][^>]*\s(on[a-z]+)\s*=\s*"([^"]*)"/gi)) {
                const seguro = m[1].toLowerCase() === 'onclick' && eOnclickSeguro(m[2]);
                if (!seguro) throw new Error(`Handler inline inesperado (${m[1]}) em ${rel}.`);
            }
            for (const padrao of proibidoHtml) {
                if (padrao.test(conteudo)) {
                    throw new Error(`Conteúdo proibido (${padrao}) encontrado em ${rel}.`);
                }
            }
            // Só JSON de configuração de runtime pode permanecer (ex.: data-rbdd-m).
            for (const m of conteudo.matchAll(/(?:^|\s)(data-[a-z0-9-]+)="[\[{]/gi)) {
                if (!RUNTIME_JSON_ATTRS.has(m[1].toLowerCase())) {
                    throw new Error(`JSON embutido (${m[1]}) encontrado em ${rel}.`);
                }
            }
        } else if (/\.(js|css)$/i.test(rel)) {
            if (proibidoAsset.test(conteudo)) {
                throw new Error(`Código de acesso/dados encontrado em ${rel}.`);
            }
        }
    }
}

async function main() {
    const slug = (process.argv[2] || ENV.PORTAL_SLUG || ENV.SLUG || SLUG_PADRAO).trim().replace(/^\/+|\/+$/g, '');
    const origem = (ENV.PORTAL_ORIGEM || ENV.PORTAL_ASSETS_URL || ORIGEM_PADRAO).replace(/\/+$/, '') + '/';
    const generator = ENV.PORTAL_GENERATOR || GENERATOR_PADRAO;
    const urlPublicaBase = (ENV.PORTAL_URL_BASE || '').replace(/\/+$/, '');
    const urlRenderBase = urlPublicaBase || 'https://portal.local';
    const outDir = path.resolve(process.cwd(), ENV.STATIC_DIR || 'static');

    console.log(`Baixando index.html e assets de ${origem}...`);
    const catalogo = await carregarOrigem(origem);
    const template = catalogo.template;
    const supabaseUrl = (ENV.PORTAL_SUPABASE_URL || ENV.SUPABASE_URL || lerMeta(template, 'portal-supabase-url')).replace(/\/+$/, '');
    const supabaseKey = ENV.PORTAL_SUPABASE_KEY || ENV.SUPABASE_KEY || lerMeta(template, 'portal-supabase-key');

    if (!supabaseUrl || !supabaseKey) {
        throw new Error('URL ou chave do Supabase não configuradas (PORTAL_SUPABASE_URL / PORTAL_SUPABASE_KEY).');
    }

    console.log(`Buscando portal "${slug}" em ${supabaseUrl}...`);
    const conteudos = await buscarTabela(supabaseUrl, supabaseKey, 'conteudo', slug);

    if (!conteudos[0]?.portal) throw new Error(`Nenhum conteúdo publicado encontrado para "${slug}".`);
    let portal;
    try {
        portal = typeof conteudos[0].portal === 'string'
            ? JSON.parse(conteudos[0].portal)
            : conteudos[0].portal;
    } catch {
        throw new Error('O JSON publicado do portal está corrompido.');
    }

    const artigos = artigosPublicados(portal);
    const rotas = {};
    const usados = new Set();
    for (const artigo of artigos) rotas[artigo.id] = caminhoDoArtigo(artigo, usados);

    const buildData = { portal, article: '', rotas, home: 'index.html', slug };
    const casca = montarCascaBuild(template);

    // Renderização única de todo o portal com o código real do index.html.
    const domRender = criarDomRender(casca, `${urlRenderBase}/${slug}/index.html`, buildData, catalogo.lucideUmd);
    const w = domRender.window;
    w.eval('estatico = window.__portalBuild; processPortal(window.__portalBuild.portal);');

    marcarLinksRenderizados(w);
    const resolverUri = (uri) => {
        w.eval('estatico.article = "";');
        const destino = destinoEstaticoDoBuild(w, uri);
        return destino === null || destino === undefined ? null : String(destino);
    };

    const paginas = [];
    const assetsUsados = new Set([...catalogo.css, JS_CONFIG, JS_UI]);
    const arquivosGerados = new Map([
        [JS_UI, catalogo.baixados.get(JS_UI)],
        [JS_RUNTIMES, BOOT_JS],
        [JS_CONFIG, gerarConfigJs(portal, slug, rotas)],
    ]);
    const escreverPagina = (arquivo, articleId, prefixo, urlDaPagina) => {
        w.eval(`${articleId ? 'showArticle' : 'showHome'}(${articleId ? JSON.stringify(articleId) : 'false'}, false);`);
        const htmlRenderizado = `<!DOCTYPE html>\n${w.document.documentElement.outerHTML}\n`;
        const { html, assetsUsados: daPagina, cssPortal, cssExtras } = estatizarPagina(htmlRenderizado, {
            prefixo,
            articleId,
            artigos,
            resolverUri,
            rotaAtual: articleId ? rotas[articleId] : 'index.html',
            urlBase: urlDaPagina,
            urlPublicaBase,
            generator,
            cssBase: catalogo.css,
            runtimes: catalogo.runtimes,
            runtimesPorTipo: catalogo.runtimesPorTipo,
        });
        if (arquivosGerados.has(CSS_PORTAL) && arquivosGerados.get(CSS_PORTAL) !== cssPortal) {
            throw new Error('O CSS do portal difere entre páginas geradas.');
        }
        arquivosGerados.set(CSS_PORTAL, cssPortal);
        for (const [rel, conteudo] of Object.entries(cssExtras)) {
            if (arquivosGerados.has(rel) && arquivosGerados.get(rel) !== conteudo) {
                throw new Error(`Conteúdo divergente para o CSS gerado ${rel}.`);
            }
            arquivosGerados.set(rel, conteudo);
        }
        for (const asset of daPagina) assetsUsados.add(asset);
        paginas.push({ arquivo, html });
    };

    escreverPagina('index.html', '', '', `${urlRenderBase}/${slug}/index.html`);
    for (const artigo of artigos) {
        const rota = rotas[artigo.id];
        escreverPagina(rota, artigo.id, '../', `${urlRenderBase}/${slug}/${rota}`);
    }
    domRender.window.close();

    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    escreverAssets(assetsUsados, catalogo.baixados, arquivosGerados, outDir);
    for (const { arquivo, html } of paginas) {
        const destino = path.join(outDir, arquivo);
        fs.mkdirSync(path.dirname(destino), { recursive: true });
        fs.writeFileSync(destino, html, 'utf8');
    }
    fs.writeFileSync(path.join(outDir, 'manifest.json'),
        `${JSON.stringify({ slug, home: 'index.html', rotas }, null, 2)}\n`, 'utf8');
    validarSaida(outDir);

    console.log(`Gerado em ${outDir}: 1 home + ${artigos.length} artigos (HTML pré-renderizado).`);
    console.log(`Assets: ${[...assetsUsados].sort().join(', ')}`);
    for (const artigo of artigos) console.log(`  - ${artigo.titulo} -> ${rotas[artigo.id]}`);
}

main().catch((erro) => {
    console.error(`Falha: ${erro.message}`);
    process.exitCode = 1;
});
