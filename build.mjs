import fs from 'node:fs';
import path from 'node:path';
import MarkdownIt from 'markdown-it';
import hljs from 'highlight.js';

const ROOT = process.cwd();
const CONTENT_DIR = path.join(ROOT, 'content');
const GUIDE_DIR = path.join(ROOT, 'content-guide');
const SRC_DIR = path.join(ROOT, 'site-src');
const OUT_DIR = path.join(ROOT, 'docs');

export const CHAPTERS = [
  { file: 'index.md',             slug: '',                   part: 'Overview', short: '课程总览与架构全景',       title: 'CMU 15-418 / 15-618：并行计算机体系结构与编程（Fall 2026 中文双版本）', subtitle: 'CMU 2026 秋季最新讲义：全部 23 份官方课件逐讲精研，涵盖乱序执行、GPU、缓存一致性、互连网络与分布式 DL', group: '课程总览' },
  { file: '01_whyparallelism.md', slug: '01_whyparallelism',  part: 'Lec 01',   short: 'L01 为什么需要并行计算',   title: 'Lecture 01：为什么需要并行计算？性能缩放与功耗墙',                        subtitle: '单核频率瓶颈、并行软件思维与现代异构多核体系概览', group: '模块 I · 处理器架构与并行编程（L01–L09）' },
  { file: '02_ilp.md',            slug: '02_ilp',             part: 'Lec 02',   short: 'L02 指令级并行与乱序执行', title: 'Lecture 02：指令级并行（ILP）、超标量与乱序执行微架构',                   subtitle: '流水线冒险、动态调度（Tomasulo/ROB）、寄存器重命名与分支预测极限', group: '模块 I · 处理器架构与并行编程（L01–L09）' },
  { file: '03_basicarch.md',      slug: '03_basicarch',       part: 'Lec 03',   short: 'L03 现代多核与 SIMD/SMT',  title: 'Lecture 03：现代多核处理器——多核、SIMD 向量化与硬件多线程',               subtitle: '指令流/数据流并发、AVX SIMD 执行与细/粗粒度多线程延迟隐藏', group: '模块 I · 处理器架构与并行编程（L01–L09）' },
  { file: '04_progmodels.md',     slug: '04_progmodels',      part: 'Lec 04',   short: 'L04 并行编程抽象模型',     title: 'Lecture 04：并行编程抽象——共享地址空间、消息传递与数据并行',              subtitle: 'Pthreads/OpenMP、MPI 与 ISPC/SPMD 抽象边界及底层硬件映射', group: '模块 I · 处理器架构与并行编程（L01–L09）' },
  { file: '05_cuda_programming.md', slug: '05_cuda_programming', part: 'Lec 05', short: 'L05 GPU 架构与 CUDA 编程', title: 'Lecture 05：GPU 微架构与 CUDA 并行编程实战',                             subtitle: 'SM 调度、Warp SIMT 执行、分块共享内存、分支发散与占用率计算', group: '模块 I · 处理器架构与并行编程（L01–L09）' },
  { file: '06_progbasics.md',     slug: '06_progbasics',      part: 'Lec 06',   short: 'L06 并行分解思维四步法',   title: 'Lecture 06：并行程序设计基础——分解、分配、编排与映射',                    subtitle: '2D 网格求解器（Grid Solver）案例、同步开销与通信边界建模', group: '模块 I · 处理器架构与并行编程（L01–L09）' },
  { file: '07_progperf1.md',      slug: '07_progperf1',       part: 'Lec 07',   short: 'L07 性能优化 I：工作调度', title: 'Lecture 07：并行程序性能优化 I——负载均衡、任务队列与工作窃取',            subtitle: '静态/半静态/动态调度、任务粒度折衷与 Work-Stealing 双端队列', group: '模块 I · 处理器架构与并行编程（L01–L09）' },
  { file: '08_progperf2.md',      slug: '08_progperf2',       part: 'Lec 08',   short: 'L08 性能优化 II：局部性',  title: 'Lecture 08：并行程序性能优化 II——通信开销、局部性与伪共享',              subtitle: 'Cache Blocking、通信-计算比、False Sharing 冲突与带宽饱和剖析', group: '模块 I · 处理器架构与并行编程（L01–L09）' },
  { file: '09_p_analysis.md',     slug: '09_p_analysis',      part: 'Lec 09',   short: 'L09 并行性能量化分析',     title: 'Lecture 09：并行算法与系统性能量化分析（Work / Span / Scaling）',        subtitle: 'Amdahl 与 Gustafson 定律、强/弱扩展模型、关键路径与 Roofline 分析', group: '模块 I · 处理器架构与并行编程（L01–L09）' },
  { file: '10_cachecoherence.md', slug: '10_cachecoherence',  part: 'Lec 10',   short: 'L10 监听缓存一致性协议',   title: 'Lecture 10：缓存一致性（Cache Coherence）——总线监听、MSI 与 MESI',       subtitle: '一致性定义（SWMR）、写失效 vs 写更新、MSI/MESI/MOESI 状态转换', group: '模块 II · 缓存一致性、互连与同步（L10–L19）' },
  { file: '11_directorycoherence.md', slug: '11_directorycoherence', part: 'Lec 11', short: 'L11 目录缓存一致性协议', title: 'Lecture 11：可扩展缓存一致性——基于目录（Directory-Based）的协议',        subtitle: '突破总线广播墙：全映射目录、3-Hop/4-Hop 事务流与目录存储开销优化', group: '模块 II · 缓存一致性、互连与同步（L10–L19）' },
  { file: '12_snoopimpl.md',      slug: '12_snoopimpl',       part: 'Lec 12',   short: 'L12 监听协议硬件实现',     title: 'Lecture 12：缓存一致性协议硬件实现——瞬态状态、拆分总线与死锁防患',      subtitle: '非原子总线上的瞬态状态（IM/SM/MI）、Writeback 竞态与多级包容性缓存', group: '模块 II · 缓存一致性、互连与同步（L10–L19）' },
  { file: '15_interconnects.md',  slug: '15_interconnects',   part: 'Lec 15',   short: 'L15 互连网络与片上路由',   title: 'Lecture 15：片上与集群互连网络——拓扑、路由、流控与虚拟通道',              subtitle: 'Mesh/Torus/Fat-Tree 对分带宽、Wormhole 交换、死锁环路与 Virtual Channels', group: '模块 II · 缓存一致性、互连与同步（L10–L19）' },
  { file: '16_synchronization.md',slug: '16_synchronization', part: 'Lec 16',   short: 'L16 同步原语与锁实现',     title: 'Lecture 16：硬件同步原语、可扩展自旋锁与屏障实现',                        subtitle: 'Test-and-Set/LL-SC/CAS、TTS 退避、Ticket/MCS 队列锁与树形/感应反转屏障', group: '模块 II · 缓存一致性、互连与同步（L10–L19）' },
  { file: '17_lockfree.md',       slug: '17_lockfree',        part: 'Lec 17',   short: 'L17 无锁数据结构设计',     title: 'Lecture 17：细粒度锁与无锁（Lock-Free）并发数据结构',                     subtitle: '乐观并发、Michael-Scott 队列、Harris 无锁链表标记删除与 ABA 内存回收', group: '模块 II · 缓存一致性、互连与同步（L10–L19）' },
  { file: '18_transactionalmem.md', slug: '18_transactionalmem', part: 'Lec 18', short: 'L18 事务内存（HTM/STM）', title: 'Lecture 18：事务内存（Transactional Memory）——语义、冲突检测与硬件支持',  subtitle: 'Eager vs Lazy 版本与冲突管理、STM 软件开销与硬件 HTM 缓存扩展实现', group: '模块 II · 缓存一致性、互连与同步（L10–L19）' },
  { file: '19_virtualmemory.md',  slug: '19_virtualmemory',   part: 'Lec 19',   short: 'L19 多核虚拟内存与 TLB',   title: 'Lecture 19：多核系统中的虚拟内存、TLB 一致性与 Shootdown 优化',          subtitle: '硬件页表遍历、TLB Shootdown IPI 核间中断风暴、Huge Pages 与 GPU 统一内存', group: '模块 II · 缓存一致性、互连与同步（L10–L19）' },
  { file: '20_consistency.md',    slug: '20_consistency',     part: 'Lec 20',   short: 'L20 内存一致性模型',       title: 'Lecture 20：硬件内存一致性模型——SC、TSO、PSO 与 Relaxed 内存序',         subtitle: 'Store Buffer 导致的写-读重排、SC-for-DRF 契约、x86 TSO 与 ARM 内存屏障', group: '模块 III · 异构计算与分布式 DL（L20–L23 + Review）' },
  { file: '20_heterogeneity.md',  slug: '20_heterogeneity',   part: 'Lec 20B',  short: 'L20B 异构多核与能效架构',  title: 'Lecture 20B：异构计算架构——大小核、暗硅与能效最优配比',                  subtitle: 'Dark Silicon 功耗约束、Hill-Marty 对称/非对称 Amdahl 模型与异构调度', group: '模块 III · 异构计算与分布式 DL（L20–L23 + Review）' },
  { file: '20_specialization_csd.md', slug: '20_specialization_csd', part: 'Lec 20C', short: 'L20C 专用硬件与领域加速', title: 'Lecture 20C：硬件专用化（DSA）与领域定制加速器设计原理',                subtitle: '去除通用控制开销、专用数据通路、片上局部缓冲与 AI/图形加速器演进', group: '模块 III · 异构计算与分布式 DL（L20–L23 + Review）' },
  { file: '21_dl_data_parallel.md', slug: '21_dl_data_parallel', part: 'Lec 21', short: 'L21 深度学习数据并行',     title: 'Lecture 21：并行深度学习 I——数据并行、AllReduce 与梯度通信优化',          subtitle: '同步/异步 SGD、Parameter Server vs Ring AllReduce 与大 Batch 扩展挑战', group: '模块 III · 异构计算与分布式 DL（L20–L23 + Review）' },
  { file: '23_dl_model_pipeline.md', slug: '23_dl_model_pipeline', part: 'Lec 23', short: 'L23 模型并行与流水线并行', title: 'Lecture 23：并行深度学习 II——张量模型并行与流水线并行系统',              subtitle: '层内张量切分（Megatron TP）、GPipe/PipeDream 1F1B 流水线气泡与 3D 并行', group: '模块 III · 异构计算与分布式 DL（L20–L23 + Review）' },
  { file: 'revision_exam1.md',    slug: 'revision_exam1',     part: 'Review',   short: '期中核心架构复盘与真题',   title: '核心架构复盘（Exam 1 Review）：多核、GPU、调度与缓存一致性综合精析',       subtitle: '贯穿期中全部核心体系结构与性能诊断考点的系统化串讲与典型题推导', group: '模块 III · 异构计算与分布式 DL（L20–L23 + Review）' }
];

const UPSTREAM_URL = 'https://www.cs.cmu.edu/~418/';
const REPO_URL = 'https://github.com/Seanium/cmu-15418-2026-cn';

function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function makeMd() {
  return new MarkdownIt({
    html: true,
    linkify: false,
    typographer: false,
    highlight(str, lang) {
      if (lang && hljs.getLanguage(lang)) {
        try { return `<pre><code class="hljs language-${lang}">${hljs.highlight(str, { language: lang, ignoreIllegals: true }).value}</code></pre>`; } catch {}
      }
      return `<pre><code class="hljs">${escapeHtml(str)}</code></pre>`;
    }
  });
}

function stripFrontmatter(mdText) {
  const m = mdText.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  return m ? mdText.slice(m[0].length) : mdText;
}

function normalizeKramdownMath(rawText, forceInline = false) {
  return rawText.replace(/\$\$([\s\S]*?)\$\$/g, (match, inner, offset, full) => {
    const hasBlockEnv = /\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?)\}/.test(inner);
    if (hasBlockEnv || inner.includes('\n')) return `\\[${inner}\\]`;
    if (forceInline) return `\\(${inner}\\)`;
    const lineStart = full.lastIndexOf('\n', offset - 1) + 1;
    let lineEnd = full.indexOf('\n', offset + match.length);
    if (lineEnd === -1) lineEnd = full.length;
    const before = full.slice(lineStart, offset).trim().replace(/^[>\s]+/, '');
    const after = full.slice(offset + match.length, lineEnd).trim();
    return (before === '' && after === '') ? `\\[${inner}\\]` : `\\(${inner}\\)`;
  });
}

function renderMarkdownProtected(rawMd, mdEngine) {
  const store = [];
  const hold = (text) => { const id = store.length; store.push(text); return `@@HOLD_${id}@@`; };
  let s = rawMd;
  s = s.replace(/(^|\n)(```[^\n]*\n[\s\S]*?\n```|~~~[^\n]*\n[\s\S]*?\n~~~)/g, (_, pre, block) => pre + hold(block));
  s = s.replace(/`[^`\n]+`/g, (m) => hold(m));
  s = normalizeKramdownMath(s, false);
  s = s.replace(/\\\[[\s\S]*?\\\]/g, (m) => hold(m));
  s = s.replace(/\$\$[\s\S]*?\$\$/g, (m) => hold(m));
  s = s.replace(/\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?)\}[\s\S]*?\\end\{\1\}/g, (m) => hold(m));
  s = s.replace(/\\\([\s\S]*?\\\)/g, (m) => hold(m));
  s = s.replace(/(?<!\\)\$(?!\$)(?!\s)(?:\\.|[^$\\\n])+?(?<!\s)(?<!\\)\$/g, (m) => hold(m));
  s = s.replace(/\*\*(?!\s)((?:(?!\*\*)[^\n])+?)(?<!\s)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(?<!\*)\*(?!\s)([^*\n]*[\u4e00-\u9fff“”（）《》「」][^*\n]*?)(?<!\s)\*(?!\*)/g, '<em>$1</em>');
  const mathPlaceholders = new Set();
  for (let i = 0; i < store.length; i++) {
    const v = store[i];
    if (v.startsWith('```') || v.startsWith('~~~') || v.startsWith('`')) s = s.replace(`@@HOLD_${i}@@`, () => v);
    else mathPlaceholders.add(i);
  }
  let html = mdEngine.render(s);
  for (const i of mathPlaceholders) html = html.replaceAll(`@@HOLD_${i}@@`, () => store[i]);
  return html;
}

function renderInlineProtected(rawText, mdEngine) {
  const store = [];
  let s = rawText;
  s = s.replace(/`[^`\n]+`/g, (m) => { const i = store.length; store.push({ t: m, code: true }); return `@@IH_${i}@@`; });
  s = normalizeKramdownMath(s, true);
  s = s.replace(/\\\[[\s\S]*?\\\]/g, (m) => { const i = store.length; store.push({ t: m, code: false }); return `@@IH_${i}@@`; });
  s = s.replace(/\$\$[\s\S]*?\$\$/g, (m) => { const i = store.length; store.push({ t: m, code: false }); return `@@IH_${i}@@`; });
  s = s.replace(/\\\([\s\S]*?\\\)/g, (m) => { const i = store.length; store.push({ t: m, code: false }); return `@@IH_${i}@@`; });
  s = s.replace(/(?<!\\)\$(?!\$)(?!\s)(?:\\.|[^$\\\n])+?(?<!\s)(?<!\\)\$/g, (m) => { const i = store.length; store.push({ t: m, code: false }); return `@@IH_${i}@@`; });
  s = s.replace(/\*\*(?!\s)((?:(?!\*\*)[^\n])+?)(?<!\s)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(?<!\*)\*(?!\s)([^*\n]*[\u4e00-\u9fff“”（）《》「」][^*\n]*?)(?<!\s)\*(?!\*)/g, '<em>$1</em>');
  for (let i = 0; i < store.length; i++) if (store[i].code) s = s.replace(`@@IH_${i}@@`, () => store[i].t);
  let html = mdEngine.renderInline(s);
  for (let i = 0; i < store.length; i++) if (!store[i].code) html = html.replaceAll(`@@IH_${i}@@`, () => store[i].t);
  return html;
}

function slugify(text, used) {
  let base = text.replace(/<[^>]+>/g, '').toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-') || 'sec';
  let id = base, n = 2;
  while (used.has(id)) id = `${base}-${n++}`;
  used.add(id);
  return id;
}

function processChapterContent(rawBody, assetPrefix, mdEngine) {
  const footnotes = [];
  const blockStore = [];
  const stashBlock = (html) => { const id = blockStore.length; blockStore.push(html); return `\n\n<div data-stash="${id}"></div>\n\n`; };
  let text = rawBody;

  text = text.replace(/!\[((?:[^\[\]]|\[[^\]]*\])*)\]\((\/?assets\/[^)]+)\)/g, (_, alt, p) => {
    const clean = p.replace(/^\/+/, '');
    const encoded = clean.split('/').map(seg => encodeURIComponent(decodeURIComponent(seg))).join('/');
    const capHtml = alt ? renderInlineProtected(alt, mdEngine) : '';
    return stashBlock(`<figure class="book-figure"><img src="${assetPrefix}${encoded}" alt="${escapeHtml(alt)}" loading="lazy" />${capHtml ? `<figcaption>${capHtml}</figcaption>` : ''}</figure>`);
  });

  text = text.replace(/<d-footnote>([\s\S]*?)<\/d-footnote>/g, (_, inner) => {
    const idx = footnotes.length + 1;
    const rendered = renderInlineProtected(inner.trim(), mdEngine);
    footnotes.push({ idx, html: rendered });
    return `<button type="button" class="fn-ref" id="fnref-${idx}" data-fn="${idx}">[${idx}]</button><span class="fn-inline" id="fn-inline-${idx}" hidden><strong>[注 ${idx}]</strong> ${rendered}</span>`;
  });

  function replaceBalanced(input) {
    const openRe = /<(p|h[1-6]|div)\b([^>]*?)\s+markdown=(?:"1"|'1'|1)([^>]*)>/i;
    let out = input, guard = 0;
    while (guard++ < 500) {
      const m = openRe.exec(out);
      if (!m) break;
      const tag = m[1].toLowerCase(), attrs = m[2] + m[3], startIdx = m.index, contentStart = startIdx + m[0].length;
      const tagTokenRe = new RegExp(`<(\\/?)${tag}\\b[^>]*>`, 'gi');
      tagTokenRe.lastIndex = contentStart;
      let depth = 1, endTagStart = -1, endTagEnd = -1, tm;
      while ((tm = tagTokenRe.exec(out)) !== null) {
        if (tm[1] === '/') { depth--; if (depth === 0) { endTagStart = tm.index; endTagEnd = tm.index + tm[0].length; break; } }
        else if (!tm[0].endsWith('/>')) depth++;
      }
      if (endTagStart === -1) break;
      const rawInner = replaceBalanced(out.slice(contentStart, endTagStart));
      let renderedInner = tag === 'div' ? renderMarkdownProtected(rawInner.trim(), mdEngine) : renderInlineProtected(rawInner.trim(), mdEngine);
      for (let i = 0; i < blockStore.length; i++) renderedInner = renderedInner.replace(`<div data-stash="${i}"></div>`, () => blockStore[i]);
      out = out.slice(0, startIdx) + stashBlock(`<${tag}${attrs}>${renderedInner}</${tag}>`) + out.slice(endTagEnd);
    }
    return out;
  }
  text = replaceBalanced(text);

  text = text.replace(/\{%\s*details\s+([\s\S]*?)%\}([\s\S]*?)\{%\s*enddetails\s*%\}/g, (_, summary, body) => {
    let innerHtml = renderMarkdownProtected(body.trim(), mdEngine);
    for (let i = 0; i < blockStore.length; i++) innerHtml = innerHtml.replace(`<div data-stash="${i}"></div>`, () => blockStore[i]);
    const sumHtml = renderInlineProtected(summary.trim(), mdEngine);
    return stashBlock(`<details class="problem-details"><summary>${sumHtml}</summary><div class="details-body">${innerHtml}</div></details>`);
  });

  let html = renderMarkdownProtected(text, mdEngine);
  for (let i = 0; i < blockStore.length; i++) html = html.replace(`<div data-stash="${i}"></div>`, () => blockStore[i]);
  html = html.replace(/<table>([\s\S]*?)<\/table>/g, '<div class="table-wrap"><table>$1</table></div>');

  const toc = [], usedIds = new Set();
  html = html.replace(/<(h[23])>([\s\S]*?)<\/\1>/g, (_, tag, inner) => {
    let customId = null;
    let cleanInner = inner.replace(/\s*\{#([a-zA-Z0-9_-]+)\}\s*$/, (__, id) => { customId = id; return ''; });
    const id = customId || slugify(cleanInner, usedIds);
    usedIds.add(id);
    toc.push({ tag, id, text: cleanInner.replace(/<[^>]+>/g, '').trim() });
    return `<${tag} id="${id}">${cleanInner}</${tag}>`;
  });

  return { html, toc, footnotes };
}

function buildSidebar(currentSlug, editionPrefix) {
  const groups = [], gMap = new Map();
  for (const ch of CHAPTERS) {
    if (!gMap.has(ch.group)) { const arr = []; gMap.set(ch.group, arr); groups.push({ name: ch.group, items: arr }); }
    gMap.get(ch.group).push(ch);
  }
  return groups.map(g => {
    const links = g.items.map(ch => {
      const href = ch.slug === '' ? `${editionPrefix}index.html` : `${editionPrefix}${ch.slug}/`;
      return `<a class="nav-link${ch.slug === currentSlug ? ' active' : ''}" href="${href}"><span class="nav-part">${ch.part}</span><span>${ch.short}</span></a>`;
    }).join('\n');
    return `<div class="sidebar-group-title">${g.name}</div>\n${links}`;
  }).join('\n');
}

function buildPageHtml(ch, idx, rendered, edition) {
  const isRoot = ch.slug === '';
  const isGuide = edition === 'guide';
  const editionPrefix = isRoot ? './' : '../';
  const assetPrefix = isGuide ? (isRoot ? '../' : '../../') : (isRoot ? './' : '../');
  const prev = idx > 0 ? CHAPTERS[idx - 1] : null;
  const next = idx < CHAPTERS.length - 1 ? CHAPTERS[idx + 1] : null;
  const prevHref = prev ? (prev.slug === '' ? `${editionPrefix}index.html` : `${editionPrefix}${prev.slug}/`) : null;
  const nextHref = next ? `${editionPrefix}${next.slug}/` : null;
  const fullHref = isGuide ? (isRoot ? '../index.html' : `../../${ch.slug}/`) : (isRoot ? './index.html' : './');
  const guideHref = isGuide ? (isRoot ? './index.html' : './') : (isRoot ? './guide/' : `../guide/${ch.slug}/`);
  const tocHtml = rendered.toc.length
    ? `<aside class="toc-sidebar" aria-label="本页目录"><div class="toc-title">本页目录</div><ul class="toc-list">${rendered.toc.map(t => `<li class="toc-${t.tag}"><a href="#${t.id}">${escapeHtml(t.text)}</a></li>`).join('')}</ul></aside>`
    : `<aside class="toc-sidebar"></aside>`;
  const footnotesHtml = rendered.footnotes.length
    ? `<section class="endnotes-section" id="footnotes"><h2>本节注释</h2><ol>${rendered.footnotes.map(f => `<li id="fn-${f.idx}">${f.html} <a class="fn-back" href="#fnref-${f.idx}">↩ 返回正文</a></li>`).join('')}</ol></section>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(ch.title)} · ${isGuide ? '交互精学版' : '讲义精译版'} · CMU 15-418 (2026)</title>
  <meta name="description" content="${escapeHtml(ch.subtitle)}" />
  <link rel="stylesheet" href="${assetPrefix}assets/styles.css" />
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/highlight.js@11.10.0/styles/github-dark.min.css" />
  <script>
    window.MathJax = {
      tex: { inlineMath: [['$', '$'], ['\\\\(', '\\\\)']], displayMath: [['$$', '$$'], ['\\\\[', '\\\\]']], processEscapes: true, tags: 'ams' },
      options: { skipHtmlTags: ['script', 'noscript', 'style', 'textarea', 'pre', 'code'] }
    };
  </script>
  <script id="MathJax-script" async src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"></script>
</head>
<body>
  <div class="progress-bar" id="readProgress"></div>
  <header class="site-header">
    <div class="header-left">
      <button type="button" class="menu-btn" id="menuToggle" aria-label="打开章节目录">☰</button>
      <a class="brand" href="${editionPrefix}index.html">CMU 15-418 (Fall 2026)<span>${isGuide ? '交互精学版' : '讲义精译版'}</span></a>
    </div>
    <div class="header-right">
      <nav class="version-switch" aria-label="切换阅读版本">
        <a href="${guideHref}" class="${isGuide ? 'active' : ''}">交互精学版</a>
        <a href="${fullHref}" class="${!isGuide ? 'active' : ''}">讲义精译版</a>
      </nav>
      <a class="icon-btn" href="${UPSTREAM_URL}" target="_blank" rel="noopener">课程官网 ↗</a>
      <a class="icon-btn" href="${REPO_URL}" target="_blank" rel="noopener" aria-label="GitHub 仓库" title="查看 GitHub 仓库">
        <svg viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>
      </a>
      <button type="button" class="icon-btn" id="themeToggle">☾ 深色</button>
    </div>
  </header>
  <div class="sidebar-backdrop" id="sidebarBackdrop" hidden></div>
  <div class="page-shell">
    <aside class="sidebar" id="sidebarNav" aria-label="全书章节导航">${buildSidebar(ch.slug, editionPrefix)}</aside>
    <main class="article-wrap">
      <header class="chapter-header">
        <div class="chapter-kicker">${escapeHtml(ch.part)} · ${isGuide ? '交互精学版' : '讲义精译版'}</div>
        <h1 class="chapter-title">${escapeHtml(ch.title)}</h1>
        <p class="chapter-subtitle">${escapeHtml(ch.subtitle)}</p>
        <div class="chapter-meta">
          <span>原课：<a href="${UPSTREAM_URL}" target="_blank" rel="noopener">CMU 15-418 / 15-618 (Fall 2026) ↗</a></span>
          <span>·</span>
          <a href="${isGuide ? fullHref : guideHref}">${isGuide ? '切换至讲义精译版 →' : '切换至交互精学版 →'}</a>
        </div>
      </header>
      <article class="prose">${rendered.html}</article>
      ${footnotesHtml}
      <nav class="chapter-pager" aria-label="章节导航">
        ${prev ? `<a class="pager-card prev" href="${prevHref}"><span class="pager-dir">← 上一节 (${escapeHtml(prev.part)})</span><span class="pager-title">${escapeHtml(prev.short)}</span></a>` : '<div></div>'}
        ${next ? `<a class="pager-card next" href="${nextHref}"><span class="pager-dir">下一节 (${escapeHtml(next.part)}) →</span><span class="pager-title">${escapeHtml(next.short)}</span></a>` : '<div></div>'}
      </nav>
    </main>
    ${tocHtml}
  </div>
  <div class="lightbox" id="imgLightbox" hidden><img id="lightboxImg" src="" alt="" /></div>
  <script src="${assetPrefix}assets/app.js"></script>
  ${isGuide ? `<script src="${assetPrefix}assets/widgets.js"></script>` : ''}
</body>
</html>`;
}

function build() {
  fs.mkdirSync(path.join(OUT_DIR, 'assets'), { recursive: true });
  fs.copyFileSync(path.join(SRC_DIR, 'styles.css'), path.join(OUT_DIR, 'assets', 'styles.css'));
  fs.copyFileSync(path.join(SRC_DIR, 'app.js'), path.join(OUT_DIR, 'assets', 'app.js'));
  fs.copyFileSync(path.join(SRC_DIR, 'widgets.js'), path.join(OUT_DIR, 'assets', 'widgets.js'));
  fs.writeFileSync(path.join(OUT_DIR, '.nojekyll'), '');

  const mdEngine = makeMd();
  let fullCount = 0, guideCount = 0;

  for (let i = 0; i < CHAPTERS.length; i++) {
    const ch = CHAPTERS[i];
    const fullPath = path.join(CONTENT_DIR, ch.file);
    if (fs.existsSync(fullPath)) {
      const raw = stripFrontmatter(fs.readFileSync(fullPath, 'utf8'));
      const assetPrefix = ch.slug === '' ? './' : '../';
      const rendered = processChapterContent(raw, assetPrefix, mdEngine);
      const outDir = ch.slug === '' ? OUT_DIR : path.join(OUT_DIR, ch.slug);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'index.html'), buildPageHtml(ch, i, rendered, 'full'));
      fullCount++;
    }
    const guidePath = path.join(GUIDE_DIR, ch.file);
    if (fs.existsSync(guidePath)) {
      const raw = stripFrontmatter(fs.readFileSync(guidePath, 'utf8'));
      const assetPrefix = ch.slug === '' ? '../' : '../../';
      const rendered = processChapterContent(raw, assetPrefix, mdEngine);
      const outDir = ch.slug === '' ? path.join(OUT_DIR, 'guide') : path.join(OUT_DIR, 'guide', ch.slug);
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, 'index.html'), buildPageHtml(ch, i, rendered, 'guide'));
      guideCount++;
    }
  }
  console.log(`Built Full: ${fullCount}/${CHAPTERS.length} | Guide: ${guideCount}/${CHAPTERS.length}`);
}

build();
