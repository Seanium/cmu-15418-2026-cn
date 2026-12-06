// Bespoke Interactive Labs for CMU 15-418 / 15-618 (Fall 2026)
(function () {
  const REGISTRY = {
    'cmu418-coherence-fsm'(el) {
      const STATES = [
        { k: 'msi_rd', n: 'MSI: PrRd (I→S)', msg: 'BusRd', next: 'S (Shared)', traffic: '若他核为 M，则触发 Flush 写回主存/直传；否则由主存供数' },
        { k: 'msi_wr', n: 'MSI: PrWr (S→M)', msg: 'BusRdX', next: 'M (Modified)', traffic: '总线广播 BusRdX 失效所有其他核的 S 副本，即使数据已在本地仍需走总线获取独占权' },
        { k: 'mesi_e', n: 'MESI: PrRd 独占 (I→E→M)', msg: 'BusRd (S-line=0) → 无总线事务', next: 'E → M (Silent Upgrade)', traffic: '单核读-改-写经典场景：首次读直接进 E 态，随后写 E→M 零总线广播！' },
        { k: 'dir_3hop', n: 'Directory: 3-Hop 读脏行', msg: 'Req→Home→Owner→Req', next: 'S (共享目录位更新)', traffic: '跨核目录协议省去全核广播：Home 查目录定向转发 Owner，Owner 直传数据给 Requester（3-Hop）' }
      ];
      let cur = 'mesi_e';
      function render() {
        const s = STATES.find(x => x.k === cur) || STATES[0];
        el.innerHTML = `
          <div class="w-header">
            <div class="w-title">交互状态机 · MSI / MESI 监听与 Directory 目录一致性事务对比</div>
            <span class="w-badge">${s.next}</span>
          </div>
          <div class="w-btn-group" style="margin:0.5rem 0;">${STATES.map(x => `<button type="button" class="w-btn ${x.k===cur?'active':''}" data-k="${x.k}">${x.n}</button>`).join('')}</div>
          <div class="w-kpis">
            <div class="w-kpi"><div class="w-kpi-label">互连消息</div><div class="w-kpi-val" style="color:var(--primary);font-size:0.84rem;">${s.msg}</div></div>
            <div class="w-kpi"><div class="w-kpi-label">目标状态</div><div class="w-kpi-val" style="font-size:0.84rem;">${s.next}</div></div>
          </div>
          <div style="font-size:0.84rem;color:var(--text-muted);margin-top:0.5rem;">${s.traffic}</div>
        `;
        el.querySelectorAll('[data-k]').forEach(b => b.addEventListener('click', () => { cur = b.dataset.k; render(); }));
      }
      render();
    },

    'cmu418-interconnect'(el) {
      el.innerHTML = `
        <div class="w-header">
          <div class="w-title">交互计算器 · 片上/集群互连拓扑（2D Mesh / 2D Torus / Ring）直径与对分带宽</div>
          <span class="w-badge" data-badge></span>
        </div>
        <div class="w-controls">
          <label class="w-field"><span class="w-field-row"><span>节点网格边长 k (总节点 N=k²)</span><span class="w-val" data-vk>8 (N=64)</span></span><input type="range" min="2" max="16" step="2" value="8" data-k /></label>
          <label class="w-field"><span class="w-field-row"><span>单链路带宽 B (GB/s)</span><span class="w-val" data-vb>50 GB/s</span></span><input type="range" min="10" max="200" step="10" value="50" data-b /></label>
        </div>
        <div class="w-kpis" data-kpis></div>
      `;
      const kEl = el.querySelector('[data-k]'), bEl = el.querySelector('[data-b]');
      const vk = el.querySelector('[data-vk]'), vb = el.querySelector('[data-vb]');
      const badge = el.querySelector('[data-badge]'), kpis = el.querySelector('[data-kpis]');
      function draw() {
        const k = +kEl.value, N = k * k, B = +bEl.value;
        vk.textContent = `${k}×${k} (N=${N})`; vb.textContent = `${B} GB/s`;
        const ringDiam = Math.floor(N / 2), meshDiam = 2 * (k - 1), torusDiam = k;
        const ringBis = 2 * B, meshBis = k * B, torusBis = 2 * k * B;
        badge.textContent = `N=${N} 节点 · Torus 对分带宽较 Mesh 翻倍且直径减半`;
        kpis.innerHTML = `
          <div class="w-kpi"><div class="w-kpi-label">Ring 直径 / 对分带宽</div><div class="w-kpi-val" style="font-size:0.84rem;">${ringDiam} hops / ${ringBis} GB/s</div></div>
          <div class="w-kpi"><div class="w-kpi-label">2D Mesh 直径 / 对分带宽</div><div class="w-kpi-val" style="font-size:0.84rem;">${meshDiam} hops / ${meshBis} GB/s</div></div>
          <div class="w-kpi"><div class="w-kpi-label">2D Torus 直径 / 对分带宽</div><div class="w-kpi-val" style="color:var(--primary);font-size:0.84rem;">${torusDiam} hops / ${torusBis} GB/s</div></div>
          <div class="w-kpi"><div class="w-kpi-label">每节点均分对分带宽</div><div class="w-kpi-val">${(torusBis / (N/2)).toFixed(1)} GB/s</div></div>
        `;
      }
      [kEl, bEl].forEach(i => i.addEventListener('input', draw));
      draw();
    }
  };

  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('[data-widget]').forEach(el => {
      el.classList.add('interactive-widget');
      const fn = REGISTRY[el.dataset.widget];
      if (fn) try { fn(el); } catch (e) { console.error(e); }
    });
  });
})();
