如果说 [Lecture 02](../02_ilp/) 揭示了单指令流乱序执行（ILP）在硅片面积、$O(W^2)$ 唤醒复杂度与功耗上的物理尽头，那么本讲（Lecture 03）则正面回答了后 Dennard 时代芯片设计的核心命题：**现代 CPU 与 GPU 究竟如何通过四大微架构支柱，把有限的晶体管转化为数量级跃升的并行吞吐？** 本精学导读以课件贯穿始终的 `sinx` 泰勒展开程序为线索，从第一性原理推导**多核复制、SIMD 向量化、硬件多线程与内存带宽墙**背后的定量法则、代码路径与工程陷阱。

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">支柱 1 · 多核复制（TLP）</div>
    <p>放弃堆砌极端复杂的单核，复制多个简化核心并行执行独立指令流。受 Pollack 定律支配：单核变慢，总吞吐按核数平方根跃升。</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">支柱 2 · 向量执行（SIMD / SIMT）</div>
    <p>将一套取指/译码前端的晶体管成本均摊到 4–32 条 ALU 通道。核心命门是控制流一致性，分支分歧最坏可致算力跌至 1/W。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">支柱 3 · 硬件多线程（Latency Hiding）</div>
    <p>以吞吐换单线程延迟：维护多套片上执行上下文，在百周期级 DRAM 停顿时零开销切换就绪线程，由利特尔定律与 SRAM 面积共同约束。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">支柱 4 · 内存带宽墙（Roofline）</div>
    <p>延迟可以隐藏，带宽不可逾越。当程序算术强度低于硬件脊点时，算力利用率锁死于带宽，唯一出路是数据复用与算子融合。</p>
  </div>
</div>

---

## 一、核心脉络与第一性原理直觉

### 1.1 现代并行处理器的设计空间图谱

一颗现代处理器无论是桌面级多核 CPU（Intel Arrow Lake、Apple M4），还是数据中心级 AI GPU（NVIDIA B200），其微架构演进都围绕两大基本矛盾展开：**如何低成本地制造更多算力（Parallel Execution）**，以及**如何不让昂贵的算力在等待数据中空转（Accessing Memory）**。

```text
                           现代处理器微架构四大支柱全景图
                                         │
            ┌────────────────────────────┴────────────────────────────┐
            ▼                                                         ▼
   【问题 A：如何扩大并发算力？】                             【问题 B：如何跨越访存墙？】
   ├── 支柱 1：多核复制 (Multi-Core / TLP)                   ├── 支柱 3：对抗访存延迟 (~100–300 cycles)
   │     · 机制：复制简化核心，运行多条独立指令流             │     · 降低延迟 (Reduce)：多级片上缓存 (L1/L2/L3)
   │     · 代价：单核变慢，需软件显式拆解线程                 │     · 隐藏延迟 (Hide)：硬件预取 + 硬件多线程
   │                                                         │       (Interleaved MT / SMT)
   └── 支柱 2：单指令多数据 (SIMD / DLP)                     └── 支柱 4：直面访存带宽 (物理硬天花板)
         · 机制：一套 Fetch/Decode 驱动 W 条 ALU 通道              · 铁律：任何延迟隐藏手段都无法突破带宽上限
         · 代价：分支分歧 (Divergence) 引发掩码浪费                · 解法：提高算术强度 (AI)、片上复用、线程协作
```

<div class="intuition-box" markdown="1">
<div class="box-label">第一性原理直觉 · 吞吐计算思维的范式转移</div>

传统单核 CPU 的优化目标是**最小化单个指令流的执行延迟**（Latency-Oriented）：哪怕牺牲巨大硅片面积建造 20 级流水线、庞大乱序窗口与巨型 L3 缓存，也要让串行程序跑得尽可能快。

现代并行处理器（尤其是 GPU）则贯彻**吞吐优先原则**（Throughput-Oriented）：**宁可让单条线程变慢（更简单的核心、排队等待执行槽），也要在相同芯片面积与功耗预算内，让单位时间完成的总工作量最大化。** 理解 CPU 与 GPU 的区别，本质上就是理解它们在这条连续谱上的不同配比：CPU 偏重“大缓存 + 预取 + 少而强的核心”，GPU 将“多核 + 宽 SIMD + 海量硬件线程”推向极致。
</div>

### 1.2 从单核标量到异构多核的真实芯片标尺（Fall 2026）

课件 Slides 20–23 与 39–40 给出了横跨十余年、从笔记本到旗舰加速卡的真实硬件坐标，直观展现了“多核 + SIMD + 异构分化”的产业收敛趋势：

| 处理器芯片 | 架构年代 | 核心拓扑（TLP 规模） | 单核 SIMD / 向量宽度 | 微架构定位与设计取向 |
| :--- | :---: | :--- | :--- | :--- |
| **Intel Core i9**（Coffee Lake） | 2018 | 8 个对称 CPU 核心 | 8 宽 FP32（256-bit AVX2） | 桌面多核基准：8 核 × 8 宽 = 64 路 FP32 并发 |
| **Apple M4**（笔记本 SoC） | 2024 | 10 CPU 核（4P + 6E）+ 10 GPU 核 | 128-bit NEON + 片上统一内存 GPU | 异构能效融合：大小核兼顾串行峰值与能效（见 [Lecture 20B](../20_heterogeneity/)） |
| **Intel Arrow Lake** | 2025 | 20 CPU 核（8P + 12E） | 256-bit AVX2 向量单元 | 混合架构：性能核扛低延迟单线程，能效核堆高吞吐 |
| **NVIDIA GTX 480**（Fermi） | 2010 | 15 颗 SM（Streaming Multiprocessor） | 32 宽 Warp（共 480 ALU，1.3 TFLOPS） | 经典教学基准：单核可驻留 48 Warp，全片约 23,000 并发元素 |
| **NVIDIA B200 GPU**（Blackwell） | 2025 | 144 颗 SM | 32 宽 Warp（18,944 个 CUDA Cores） | 极致吞吐机器：将“简核 + 宽 SIMT + 超大寄存器池 + HBM 带宽”推向极限 |

---

## 二、支柱 1：多核复制的硅片经济学与代码剖析

### 2.1 为什么不继续做“更聪明的单核”：Pollack 定律与单核退化悖论

课件 Slides 10–15 以 `sinx` 的前三条指令为例，击碎了对超标量单核的盲目乐观：

```asm
ld  r0, addr[r1]    ; 读取 x[i]
mul r1, r0, r0      ; 依赖 r0 (RAW) -> 计算 x^2
mul r1, r1, r0      ; 依赖 r1 (RAW) -> 计算 x^3
```

即便硬件配备 2 路甚至 8 路超标量译码与执行单元，这段紧凑依赖链内部**根本不存在可用的 ILP**。在单核时代（如 Pentium 4），芯片把绝大部分晶体管消耗在巨型数据缓存、乱序调度队列、分支预测器与预取器上，但收益严重递减。

微架构领域著名的**波拉克经验定律**（Pollack's Rule）定量刻画了这一物理现实：在相同工艺节点下，单核性能仅大致与核心晶体管面积的平方根成正比。

<div class="formula-card" markdown="1">
<div class="box-label">核心定量定律 · Pollack 定律与多核面积吞吐收益</div>

$$\text{Perf}_{\text{single}}(A) \propto \sqrt{A}$$

若将固定总核心面积 $A_0$ 均分为 $N$ 颗微架构更简洁的对称核心（每核面积 $A_0 / N$），则：

$$\text{Perf}_{\text{1-core}} = \frac{1}{\sqrt{N}} \cdot \text{Perf}_{\text{baseline}}, \qquad \text{Perf}_{N\text{-core, ideal}} = N \cdot \frac{1}{\sqrt{N}} \cdot \text{Perf}_{\text{baseline}} = \sqrt{N} \cdot \text{Perf}_{\text{baseline}}$$

</div>

代入 $N = 2$，单核性能降至 $1 / \sqrt{2} \approx 0.707\times$，双核聚合算力达到 $\sqrt{2} \approx 1.414\times$——这正是课件 Slide 14 所举数值例子的物理原型（单核速度 $0.75\times$，双核聚合 $2 \times 0.75 = 1.5\times$）。更重要的是功耗优势：由于乱序发射队列与旁路网络的动态功耗随宽度超线性暴涨，简化核心在**每瓦特吞吐**上的收益远高于面积本身。

但这立刻带来**单核退化悖论**：若直接用 `gcc` 编译串行 `sinx` 跑在双核简化芯片上，程序只能占用其中 1 颗核，实测“加速比”反而变成 **$0.75\times$（变慢 25%）**。多核把性能红利的“免费午餐”彻底终结，逼迫软件必须显式表达并行性。

### 2.2 显式线程 (`pthreads`) vs. 数据并行声明 (`forall`)

对比课件 Slides 16–17 的两种软件并行写法，能清晰看出编程抽象对硬件映射的决定性影响：

```c
// 方式 A：使用 pthreads 手动切分数组与管理线程生命周期（Slide 16）
typedef struct {
    int N, terms;
    float *x, *result;
} my_args;

void* my_thread_start(void* thread_arg) {
    my_args* args = (my_args*)thread_arg;   // 注：原课件此处将 args 与 thread_args 混写，实际应统一指针名
    sinx(args->N, args->terms, args->x, args->result);
    return NULL;
}

void parallel_sinx(int N, int terms, float* x, float* result) {
    pthread_t thread_id;
    my_args args = { N / 2, terms, x, result };
    pthread_create(&thread_id, NULL, my_thread_start, &args); // 工作线程处理前半段 [0, N/2)
    sinx(N - args.N, terms, x + args.N, result + args.N);     // 主线程同时处理后半段 [N/2, N)
    pthread_join(thread_id, NULL);                            // 等待汇合
}
```

```c
// 方式 B：声明式数据并行 forall（Slide 17 / 31，虚构语言，对应后续 ISPC / OpenMP / CUDA 思想）
void sinx(int N, int terms, float* x, float* result) {
    forall (int i from 0 to N - 1) { // 程序员显式承诺：所有迭代 i 彼此无数据依赖
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++) {
            value += sign * numer / denom;
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **工程对比**：`pthreads` 版本把线程数（2 线程）和静态切分策略硬编码进业务逻辑，换到 16 核机器上需要重写；而 `forall` 只声明“迭代间独立”这一语义事实，使编译器/运行时既能自动生成多核线程池，又能同时将其向量化到单核内部的 SIMD 单元上——这也是 [Lecture 04](../04_progmodels/) 即将深入展开的抽象解耦原则。

![课件 Slide 39：Intel Core i9 (Coffee Lake) 8 核 × 8 宽 AVX2 SIMD 芯片组织与 CMU 校内实验机规格。多核提供 8 条独立控制流，每核内部用一套 Fetch/Decode 驱动 8 条 32 位浮点 ALU 通道，构成“跨核 TLP + 核内 DLP”的两级并发结构。](/assets/images/03_basicarch_s39.png)

---

## 三、支柱 2：SIMD 向量执行、AVX2 代码剖析与分支发散模型

### 3.1 硅片摊薄直觉：一套前端驱动 W 条 ALU

在一颗现代 CPU 核心中，浮点加乘 ALU 本身只占极小的硅片面积；真正昂贵的是指令取指、x86 变长译码、寄存器重命名、分支预测和乱序调度器。观察 `sinx` 的循环体不难发现：**所有迭代 $i \in [0, N)$ 执行的指令序列完全一致，仅仅操作的数据不同。**

**SIMD**（Single Instruction, Multiple Data）的本质，是用**一套取指/译码控制逻辑同时向 $W$ 条并行 ALU 通道广播同一条指令**，将昂贵的控制流管理成本摊薄为原来的 $1/W$。当我们将 16 颗核心与每核 8 宽 SIMD 结合时（Slide 30），全芯片仅需维护 16 条独立指令流，即可在单周期内并发驱动 $16 \times 8 = 128$ 个浮点 ALU。

### 3.2 显式 SIMD 代码剖析：手写 AVX2 Intrinsics

将标量 `sinx` 改写为 256 位 AVX2 向量代码（单次迭代步进 `i += 8`，同时处理 8 个 32 位 `float`），关键代码路径如下（基于 Slides 28–29 并修正课件中教学伪码的类型细节）：

```c
#include <immintrin.h>

void sinx_avx2(int N, int terms, float* x, float* result) {
    float three_fact = 6.0f; // 3!
    for (int i = 0; i < N; i += 8) {                       // 假设 N 为 8 的整数倍且首地址满足对齐要求
        __m256 origx = _mm256_load_ps(&x[i]);              // vmovaps ymm0, [x + 4*i]（未对齐时须用 _mm256_loadu_ps）
        __m256 value = origx;
        __m256 x2    = _mm256_mul_ps(origx, origx);        // 提前复用 x^2，避免内层重复计算
        __m256 numer = _mm256_mul_ps(origx, x2);           // x^3
        __m256 denom = _mm256_broadcast_ss(&three_fact);   // 将标量 6.0f 广播填充到 8 条通道
        float sign   = -1.0f;

        for (int j = 1; j <= terms; j++) {
            __m256 vsign = _mm256_set1_ps(sign);           // 标量符号广播为 8 宽向量
            __m256 tmp   = _mm256_div_ps(_mm256_mul_ps(vsign, numer), denom);
            value = _mm256_add_ps(value, tmp);
            numer = _mm256_mul_ps(numer, x2);
            float factor = (float)((2 * j + 2) * (2 * j + 3));
            denom = _mm256_mul_ps(denom, _mm256_set1_ps(factor));
            sign  = -sign;
        }
        _mm256_store_ps(&result[i], value);                // vmovaps [result + 4*i], ymm
    }
}
```

<div class="callout" markdown="1">
**代码细节纠错与工程注意**（对照 Slides 28–29）：

1. **寄存器位宽**：Slide 29 汇编示意中写作 `xmm0`（128 位 SSE 寄存器），实际 8 宽单精度 AVX/AVX2 指令操作的是 256 位 **`ymm0`–`ymm15`** 寄存器（如 `vmovaps ymm0, ...`、`vmulps ymm1, ymm0, ymm0`）。
2. **对齐与尾部处理**：`_mm256_load_ps` 要求指针按 **32 字节对齐**，否则触发硬件段错误（SIGSEGV），工程中通常改用 `_mm256_loadu_ps`（现代微架构上对齐命中时零额外代价）；当 $N$ 非 8 的倍数时，还必须补写标量收尾循环或掩码访存。
3. **函数签名细节**：Slide 28–29 出现了 `_mm256_set1ps`（少下划线，标准名为 `_mm256_set1_ps`）和向 `_mm256_broadcast_ss` 直接传整型值（标准参数是 `const float*` 指针）的教学简写，实战编译需采用上方修正版。
</div>

### 3.3 显式 SIMD（CPU）vs. 隐式 SIMD / SIMT（GPU）

虽然 CPU 与 GPU 都依赖 SIMD 摊薄控制开销，但二者的软硬件分工截然不同（Slides 37–38）：

| 对比维度 | CPU 显式 SIMD（Explicit SIMD） | GPU 隐式 SIMD / SIMT（Implicit SIMD） |
| :--- | :--- | :--- |
| **二进制指令形态** | 可在反汇编中直接看到向量指令（`vmovaps`、`vmulps`、`vfmadd231ps`） | 编译器生成标量视角的线程程序，硬件接口本身是数据并行 `execute(kernel, N)` |
| **向量化绑定时机** | **编译期静态决定**（手写 Intrinsics、ISPC/`forall`、或编译器自动向量化） | **运行期硬件动态聚合**：将 32 个相邻线程捆绑为 1 个 **Warp** 锁步执行 |
| **分支掩码管理** | 编译器/程序员显式生成比较掩码（`vcmpps`）+ 混合写回（`vblendvps` / AVX-512 `k0–k7`） | 硬件透明维护**活跃掩码**（Active Mask）与重聚栈（Reconvergence Stack） |
| **典型向量宽度 $W$** | 4（SSE 128-bit）、8（AVX2 256-bit）、16（AVX-512 512-bit） | 32（NVIDIA Warp）、32 或 64（AMD Wavefront） |
| **编译器自动向量化局限** | C/C++ 指针别名（Aliasing）与复杂循环依赖导致自动向量化极其脆弱 | 无需编译器猜依赖：程序员在启动 Kernel 时已显式声明数万独立实例 |

### 3.4 控制流分歧（Control Divergence）的精确效率推导

SIMD 共享同一条程序计数器（PC），这意味着当向量组内不同通道在 `if / else` 条件上走向不同分支时，硬件**无法同时执行两个分支**，只能通过**执行掩码**（Execution Masking）串行执行两条路径，并将非活跃通道的计算结果直接丢弃。

![课件 Slide 34：8 宽 SIMD 在 `if (x > 0)` 分支上的掩码执行时序图。条件求值掩码为 `T, T, F, T, F, F, F, F`，`if` 与 `else` 分支被迫串行轮流执行，非活跃 ALU 通道输出被屏蔽丢弃（红叉），分支结束后重新汇合恢复满速。](/assets/images/03_basicarch_s34.png)

设 SIMD 宽度为 $W$，`if` 分支耗时 $C_{\text{then}}$ 周期，`else` 分支耗时 $C_{\text{else}}$ 周期，当前向量组中恰好有 $k \in \{0, 1, \dots, W\}$ 条通道满足条件（`T`），其余 $W - k$ 条通道进入 `else`（`F`）：

1. **一致性执行**（Coherent Execution，$k = W$ 或 $k = 0$）：硬件跳过空分支，所有 $W$ 条通道全部有效，利用率 $\eta_{\text{SIMD}} = 100\%$。
2. **分歧执行**（Divergent Execution，$1 \le k \le W - 1$）：两条路径串行执行，总耗时 $C_{\text{then}} + C_{\text{else}}$，消耗总通道周期 $W(C_{\text{then}} + C_{\text{else}})$，但有效通道周期仅为 $k \cdot C_{\text{then}} + (W - k) \cdot C_{\text{else}}$。

<div class="formula-card" markdown="1">
<div class="box-label">核心方程 · SIMD 控制流分歧效率与高宽度概率坍缩</div>

$$\eta_{\text{SIMD}}(k) = \frac{k \cdot C_{\text{then}} + (W - k) \cdot C_{\text{else}}}{W \cdot (C_{\text{then}} + C_{\text{else}})}, \qquad 1 \le k \le W - 1$$

当单边长分支（$C_{\text{then}} \gg C_{\text{else}} \approx 0$）仅被 $k = 1$ 条通道命中时，效率坠落至最坏下界：

$$\lim_{C_{\text{else}} \to 0} \eta_{\text{SIMD}}(1) = \frac{1}{W}$$

若各通道独立以概率 $p$ 进入 `if` 分支，则整组保持**完全一致**（无分歧）的概率随宽度 $W$ 呈指数坍缩：

$$P(\text{coherent}) = p^W + (1 - p)^W$$

</div>

- **代入 Slide 34 精确核验**：$W = 8$，$k = 3$（ALU 1、2、4 为 `T`），$C_{\text{then}} = 3$ 周期，$C_{\text{else}} = 2$ 周期：
  $$\eta_{\text{SIMD}}(3) = \frac{3 \times 3 + 5 \times 2}{8 \times (3 + 2)} = \frac{19}{40} = 47.5\%$$
- **宽 SIMD 的残酷缩放**：取 $p = 0.5$ 时，8 宽 AVX2 保持一致的概率仅 $2 \times 0.5^8 \approx 0.78\%$；而在 32 宽 GPU Warp 上骤降至 $2 \times 0.5^{32} \approx 4.66 \times 10^{-10}$（几乎必然分歧），极端单边分歧效率低至 **$1/32 = 3.125\%$**！
- **工程破局策略**：消除分支分歧不是禁止写 `if`，而是让**相邻索引的数据走向相同分支**——例如在光线追踪或稀疏计算中，先按材质/任务类型做**流压缩**（Stream Compaction）或**基数排序**（Radix Sort）再批量发射。

---

## 四、支柱 3：攻克访存延迟与硬件多线程定量模型

### 4.1 延迟 vs. 带宽的直觉锚点：AWS Snowmobile 类比

在进入微架构之前，必须彻底区分内存子系统的两个正交指标（Slides 43–45）：
- **访存延迟**（Memory Latency）：单次 `load` / `store` 请求从发出到数据返回所经历的时间（片外 DRAM 典型值约 **100–300 个时钟周期**，约 60–100 ns）；
- **访存带宽**（Memory Bandwidth）：内存系统单位时间内能够持续供给处理器的数据总量（如 DDR3 约 25 GB/s，GDDR5 约 177 GB/s，现代 HBM3e 可达 3–8 TB/s）。

课件用**匹兹堡到纽约（约 370 英里）传输海量数据**的例子建立了极强的物理直觉：
- 通过 25 MB/s 的网络链路传输 $10^{11}\text{ B}$（100 GB，注：原 Slide 44 标题笔误写作 `100 PB`）需约 1.1 小时，传输 $1\text{ EB}$（$10^{18}\text{ B}$）则需 **1,267 年**；
- 改用满载硬盘的卡车 **AWS Snowmobile** 沿高速开 6.5 小时送达纽约：它的**单次延迟极高**（6.5 小时），但单车运载 100 PB 的**有效聚合带宽高达约 $4.3\text{ TB/s}$**，碾压普通光纤！

**微架构映射**：片外 DRAM 停顿源于真数据依赖（`ld r0, mem[r2]` $\to$ `add r0, r0, r1`）。现代硬件对抗延迟的三件武器泾渭分明：

| 防御机制 | 作用机理（降低 vs. 隐藏） | 适用场景 | 核心局限与代价 |
| :--- | :--- | :--- | :--- |
| **多级缓存**（L1/L2/L3） | **降低延迟**（Latency Reduction），顺带提供超高片上带宽 | 具备强时间局部性或空间局部性的工作集 | 芯片面积昂贵；面对超大随机访问或流式遍历时命中率崩溃 |
| **硬件预取**（Prefetching） | **隐藏延迟**（Latency Hiding）：预测未来地址提前装入缓存 | 规则步长访问（顺序数组、固定 Stride） | **预测失误会反向拖慢性能**：白占宝贵内存带宽并驱逐有用缓存行（Cache Pollution） |
| **硬件多线程**（Hardware MT） | **隐藏延迟**（Latency Hiding）：单核交错运行多条独立线程 | 大规模独立并发任务（高 TLP/DLP） | 需要额外片上上下文 SRAM；**拉长单线程完成时间**；加重缓存与内存带宽竞争 |

### 4.2 利特尔定律（Little's Law）与最小硬件线程数推导

排队论中的**利特尔定律**指出：在稳态系统中，系统内平均并发任务数 $L$ 等于平均服务吞吐率 $\lambda$ 与单个任务平均驻留时间 $W$ 的乘积：$L = \lambda \cdot W$。

将一颗处理器核心建模为“计算—访存停顿”闭环：
- 设每条线程连续执行 $T_{\text{run}}$ 周期算术指令后，发起主存访问并陷入长达 $L_{\text{stall}}$ 周期的停顿；
- 单条线程完成一轮“执行 + 停顿”的固有周期为 $W_{\text{cycle}} = T_{\text{run}} + L_{\text{stall}}$；
- 为使核心 ALU 保持 $100\%$ 饱和，核心每 $T_{\text{run}}$ 周期必须调度完成 1 个线程计算段，目标吞吐率 $\lambda_{\text{target}} = 1 / T_{\text{run}}$。

<div class="formula-card" markdown="1">
<div class="box-label">核心方程 · 延迟隐藏最小线程数、切换开销上限与带宽-延迟积（BDP）</div>

1. **细粒度零开销交错多线程**（$T_{\text{switch}} = 0$，每周期可切换线程）维持 ALU 满载所需最小硬件线程数：
$$N_{\text{hw-threads}} \ge \left\lceil \lambda_{\text{target}} \cdot W_{\text{cycle}} \right\rceil = \left\lceil \frac{T_{\text{run}} + L_{\text{stall}}}{T_{\text{run}}} \right\rceil = 1 + \left\lceil \frac{L_{\text{stall}}}{T_{\text{run}}} \right\rceil$$

2. **粗粒度事件触发多线程**（仅在长停顿时切换，每次冲刷流水线耗时 $T_{\text{switch}}$）的 ALU 利用率上限与最小线程数：
$$U_{\max} = \frac{T_{\text{run}}}{T_{\text{run}} + T_{\text{switch}}}, \qquad N_{\text{coarse, min}} = 1 + \left\lceil \frac{L_{\text{stall}}}{T_{\text{run}} + T_{\text{switch}}} \right\rceil$$

3. **片外内存子系统的带宽-延迟积**（Bandwidth-Delay Product, BDP）：将利特尔定律直接应用于主存总线，打满带宽 $B_{\text{mem}}$ 所需的**瞬时在途访存字节数**为：
$$\text{Bytes-in-Flight} = B_{\text{mem}} \times L_{\text{DRAM}}$$

</div>

**三大定量洞察**：
- **吞吐计算权衡的数学显影**（对照 Slide 55）：当并发线程数 $N > 1 + L_{\text{stall}} / T_{\text{run}}$ 进入过饱和区时，总吞吐锁定 $100\%$，但单条线程完成一轮的时间从 $T_{\text{run}} + L_{\text{stall}}$ 膨胀至 **$N \cdot T_{\text{run}}$**——多出来的那段时间里，线程处于 `Runnable` 状态却因 ALU 被其他线程占用而被迫排队。
- **独立任务规模的乘法爆炸**（对照 Slide 61 假想芯片）：16 核 × 8 宽 SIMD × 4 硬件线程/核 = 64 条并发指令流，软件必须同时提供至少 **$16 \times 8 \times 4 = 512$ 个独立工作元素**才能完全发挥芯片的延迟隐藏能力；而在 NVIDIA GTX 480（15 核 × 48 Warp × 32 通道）上，这一数字高达 **$23,040$ 个并发数据元素**！
- **BDP 解释为何 GPU 需要两万并发线程**：以 GTX 480 为例（$B_{\text{mem}} = 177\text{ GB/s}$，$L_{\text{DRAM}} \approx 300\text{ ns}$），$\text{Bytes-in-Flight} = 177 \times 10^9 \times 300 \times 10^{-9} = \mathbf{53.1\text{ KB}}$，意味着任意瞬间整片 GPU 必须有超过 400 个 128 B 缓存行同时在途飞行，才能喂饱显存控制器。

### 4.3 四大微架构发射槽位全景对比（横纵向浪费消除）

理解超标量、交错多线程、同时多线程（SMT）与 SIMD 的最佳方式，是观察它们在 4 槽位执行引擎中如何填补**横向浪费**（同周期部分发射槽空闲）与**纵向浪费**（整周期因长延迟停顿完全空转）：

```text
  时钟   (A) 单线程超标量         (B) 细粒度交错多线程      (C) 同时多线程 (SMT)        (D) 4 宽 SIMD 向量核
  周期   (Superscalar ILP)       (Fine-Grained MT)        (Superscalar + MT)         (Single Stream, 4 Lanes)
        Slot0 Slot1 Slot2 Slot3  Slot0 Slot1 Slot2 Slot3  Slot0 Slot1 Slot2 Slot3    Lane0 Lane1 Lane2 Lane3
  ────  ───────────────────────  ───────────────────────  ───────────────────────    ───────────────────────
   T1   [ T1 ][ T1 ][    ][    ] [ T1 ][ T1 ][    ][    ] [ T1 ][ T1 ][ T2 ][ T2 ]   [I0:d0][I0:d1][I0:d2][I0:d3]
   T2   [ T1 ][    ][    ][    ] [ T2 ][    ][    ][    ] [ T1 ][ T2 ][ T3 ][ T3 ]   [I1:d0][I1:d1][I1:d2][I1:d3]
   T3   [    ][    ][    ][    ] [ T3 ][ T3 ][ T3 ][    ] [ T2 ][ T3 ][ T4 ][    ]   [I2:d0][  X  ][I2:d2][  X  ]
   T4   [    ][    ][    ][    ] [ T4 ][ T4 ][    ][    ] [ T3 ][ T4 ][ T4 ][ T1 ]   [  X  ][I3:d1][  X  ][I3:d3]
   T5   [ T1 ][ T1 ][ T1 ][    ] [ T1 ][ T1 ][ T1 ][    ] [ T1 ][ T1 ][ T2 ][ T3 ]   [I4:d0][I4:d1][I4:d2][I4:d3]
   T6   [    ][    ][    ][    ] [ T2 ][ T2 ][    ][    ] [ T2 ][ T4 ][ T4 ][ T1 ]   [  .. 全 4 通道 DRAM 停顿 .. ]
  ────  ───────────────────────  ───────────────────────  ───────────────────────    ───────────────────────
  诊断  横向浪费 + 纵向浪费均严重 消除纵向浪费，保留横向浪费 同时消除横向与纵向浪费！    零前端冗余，但惧分歧(X)与停顿
```

### 4.4 片上上下文容量的硬约束：SRAM 端口平方定律与 GPU 占用率悬崖

![课件 Slide 58：固定容量的片上上下文存储（寄存器堆 / L1）被划分为 4 套大型执行上下文。相比 Slide 57 的 16 套小型上下文，单线程可用工作集更大，但延迟隐藏能力大幅下降。](/assets/images/03_basicarch_s58.png)

既然硬件多线程能完美隐藏延迟，为何 CPU 不每核放 64 套线程上下文，而 GPU 却能轻松装下 48 个 Warp（1,536 线程）？答案藏在两道物理铁律之中：

1. **固定片上容量分割与 GPU 占用率悬崖**（Occupancy Cliff）：
   设单核片上寄存器总容量为 $C_{\text{RF}}$ 字节，SIMD 宽度为 $W_{\text{SIMD}}$，每条通道占用 $R_{\text{per-thread}}$ 个 32 位（4 B）寄存器，则可同时驻留的硬件线程组（Warp）上限为：
   $$N_{\text{warps}} = \min\!\left(N_{\text{warps, max}},\; \left\lfloor \frac{C_{\text{RF}}}{W_{\text{SIMD}} \cdot R_{\text{per-thread}} \cdot 4\text{ B}} \right\rfloor\right)$$
   以课件 Slide 62 的 **NVIDIA GTX 480** 为例（$C_{\text{RF}} = 128\text{ KB} = 32,768$ 个 32 位寄存器，$W_{\text{SIMD}} = 32$，$N_{\text{warps, max}} = 48$）：
   - 跑满 48 个 Warp（100% Occupancy），每线程最多只能用 $\lfloor 32768 / (48 \times 32) \rfloor = \mathbf{21}$ 个寄存器；
   - 若局部变量增多导致寄存器涨到 32 个/线程，并发 Warp 数立刻跌至 **32 个**（占用率 $66.7\%$）；涨到 64 个/线程则腰斩至 **16 个**（$33.3\%$），延迟隐藏能力断崖式下跌！
2. **多端口 SRAM 面积的二次方爆炸**：
   宽超标量 + SMT CPU 需要集中式物理寄存器堆在同一周期响应多条独立指令的任意读写（例如 8–12 读端口 + 4–6 写端口，总端口数 $P$）。每增 1 个端口都要同时新增字线、位线与访问管，导致单比特 SRAM 单元面积呈**二次方膨胀**：
   $$A_{\text{cell}}(P) \propto (1 + \alpha P)^2 = \Theta(P^2)$$
   因此 **CPU 的 SMT 通常止步于 2 路**（Intel Hyper-Threading）或 4 路；而 **GPU 放弃全局多端口集中寄存器堆**，改用高密度的**多体单端口 SRAM Bank + 操作数收集器**（Operand Collector），容忍略高单次读延迟与 Bank 冲突，换取单核 128 KB（Fermi）乃至 256 KB（Ampere/Hopper/Blackwell）的巨型上下文容量。

---

## 五、支柱 4：内存带宽墙与 Roofline 第一性原理

![课件 Slide 65：CPU 与 GPU 存储层次结构对比。CPU 依托 8 MB 大 L3 缓存与预取压低片外访存频次（25 GB/s DDR3），GPU 依托 128 KB 巨型片上寄存器上下文与 177 GB/s 高带宽 GDDR5 硬扛海量并发访存。](/assets/images/03_basicarch_s65.png)

### 5.1 Roofline 性能上界与脊点（Ridge Point）

隐藏延迟只能让内存控制器保持忙碌，却永远无法让芯片获得超过引脚物理上限的字节传输速率。设芯片峰值算力为 $P_{\text{peak}}$（FLOP/s），持续主存带宽为 $B_{\text{mem}}$（Byte/s），定义程序的**算术强度**（Arithmetic Intensity, AI）为每搬运 1 字节主存数据所执行的浮点运算次数：

<div class="formula-card" markdown="1">
<div class="box-label">核心方程 · 算术强度、Roofline 性能天花板与硬件脊点</div>

$$\text{AI} = \frac{\text{Total FLOPs}}{\text{Total DRAM Bytes Transferred}} \quad [\text{FLOP/Byte}]$$

$$P_{\text{attained}} \le \min\!\Big(P_{\text{peak}},\;\; \text{AI} \times B_{\text{mem}}\Big), \qquad \text{Ridge Point:}\;\; \text{AI}^* = \frac{P_{\text{peak}}}{B_{\text{mem}}}$$

</div>

- **带宽受限区**（$\text{AI} < \text{AI}^*$）：算力利用率被锁死在 $\eta = \text{AI} / \text{AI}^* < 1$。此时**再怎么增加并发线程、调优乱序执行或隐藏延迟都毫无用处**（Slide 67 铁律）。
- **计算受限区**（$\text{AI} \ge \text{AI}^*$）：主存总线不再卡脖子，优化重点转向提升 SIMD 效率、指令级并行与消除分支分歧。

### 5.2 复核 Slide 66 思想实验：为什么 3% 利用率的 GPU 仍比 CPU 快 7 倍？

考虑超大数组单精度逐元素相乘 `C[i] = A[i] * B[i]`（数百万元素，完全溢出片上缓存且无复用）：
- **算术强度**：每元素读 `A[i]`（4 B）+ 读 `B[i]`（4 B）+ 写 `C[i]`（4 B）$= 12\text{ B}$，仅做 1 次乘法（1 FLOP），故 $\text{AI} = \frac{1}{12} \approx 0.0833\text{ FLOP/B}$。
- **NVIDIA GTX 480**（480 MUL @ 1.2 GHz，$B_{\text{mem}} = 177\text{ GB/s}$）：
  - 仅按乘法峰值：$P_{\text{peak, MUL}} = 480 \times 1.2\text{ GHz} = 576\text{ GFLOP/s}$；
  - 喂饱全部 ALU 所需带宽：$B_{\text{req}} = 576 \times 10^9 \times 12 = 6,912\text{ GB/s}$（按 $1024^4$ 换算约 $6.29\text{ TiB/s}$，课件写作约 $6.4\text{ TB/s}$）；
  - 硬件脊点：$\text{AI}^* = 576 / 177 = 3.25\text{ FLOP/B}$；
  - 实际性能与利用率：$P_{\text{GPU}} = 0.0833 \times 177 \approx \mathbf{14.75\text{ GFLOP/s}}$，$\eta_{\text{GPU}} = 14.75 / 576 \approx \mathbf{2.56\%}$（约 $3\%$）。
- **Core i7 Gen 4 四核 CPU**（2.6 GHz，8 宽 AVX2，$B_{\text{mem}} = 25\text{ GB/s}$）：
  - 实际性能：$P_{\text{CPU}} = 0.0833 \times 25 \approx \mathbf{2.08\text{ GFLOP/s}}$；
  - **加速比**：$P_{\text{GPU}} / P_{\text{CPU}} = 177 / 25 = \mathbf{7.08\times}$（约 $7\times$）！

**极其深刻的工程推论**：在带宽受限负载上，GPU 相对 CPU 的实测加速比**只取决于两者的显存/内存带宽之比**，与纸面峰值 FLOPS 差距毫无关系！因此高性能并行软件（Slide 68）必须牢记**算术几乎免费、片外搬运极贵**的原则：通过**线程内缓存分块**（Cache Blocking）、**线程间片上共享内存协作**以及**算子融合**（Kernel Fusion）来减少主存字节流量、推高 $\text{AI}$。

---

## 六、架构全景整合与 OS—硬件两级调度边界

### 6.1 现代多核芯片的七级合成演进（Slides 72–80）

课件最后用一套连贯的演化序列，将本讲所有零散积木组装成一颗真实的现代多核处理器：

| 演进阶段（对应 Slide） | 硬件配置增量 | 软件需做出的改变 | 性能瓶颈转移方向 |
| :--- | :--- | :--- | :--- |
| 1. 标量单核（S72） | 1 核 × 1 ALU（1 inst/clk） | 原始串行 `sinx` | 单指令流顺序瓶颈 |
| 2. 超标量单核（S73） | 1 核 × 2 发射（动态 ILP） | **无需修改代码** | 受限于单线程数据依赖（RAW） |
| 3. 双核 / 四核（S74, S76） | 2–4 核（多独立指令流） | `pthreads` 或 `forall` 显式并行 | 控制逻辑随核数线性复制，硅面积效率偏低 |
| 4. 多核 + SIMD（S77） | 4 核 × 8 宽 SIMD（32 元素/clk） | 向量化（Intrinsics / `forall`） | 单核内遭遇长延迟 DRAM 访存停顿 |
| 5. 多核 + SIMD + 多线程（S78） | 每核增至 2 套硬件执行上下文 | 暴露至少 $4 \times 2 \times 8 = 64$ 路并发 | 线程内指令级资源未饱和 |
| 6. 完整多核芯片（S79–S80） | 4 核 × 2 路 SMT × (1 标量 + 1 条 8 宽 SIMD) + 私有 L1/L2 + 共享 L3 + 片上互连 + 内存控制器 | 多核调度 + 向量化 + 局部性分块 | 最终受限于片外 DRAM 带宽与跨核一致性（见 [Lecture 10](../10_cachecoherence/)） |

### 6.2 操作系统调度 vs. 硬件上下文调度（深度解析 Slide 81）

在 Slide 81 给出的 **2 物理核 × 每核 2 套执行上下文（共 4 个逻辑核）** 芯片上，必须清晰划清**两级调度器**的边界：
- **操作系统调度器**（OS Scheduler，毫秒级）：决定把哪些软件线程（`pthreads`）装入哪些硬件执行上下文（Logical CPUs）；
- **核心内硬件调度器**（Hardware Thread Scheduler，时钟周期级）：一旦线程上下文已驻留片上寄存器，由硬件在每个时钟周期零开销决定发射哪条线程的指令，完全不触发 OS 介入。

针对 Slide 81 的两个经典思考场景：
1. **启动 2 个 `pthreads`**：拓扑感知的现代 OS（如 Linux CFS）会将它们分散调度到 **Core 0 Context 0** 与 **Core 1 Context 0**，而非挤在同一核的 2 个 SMT 上下文上——因为同核 SMT 兄弟线程共享同一套标量/SIMD 执行单元与 L1/L2 缓存，分散到双物理核才能获得 $2\times$ 满额算力与缓存容量。
2. **启动 5 个 `pthreads`**（超订 Oversubscription）：硬件仅有 4 套片上上下文，第 5 个线程无法常驻硬件。OS 被迫在时间片到期时触发微秒级上下文切换（将全部标量与 YMM/ZMM 向量寄存器压栈写回内存），不仅冲刷 L1/L2 局部性，在同步屏障（Barrier）或自旋锁前更会引发灾难性的**持锁者/迟到者被抢占护航效应**（Convoy Effect）。

---

## 七、边界条件与常见架构误区（Pitfalls）

<div class="compare-grid">
  <div class="compare-card">
    <h4>误区 1：混淆“指令流一致性”与“缓存一致性”</h4>
    <p>Slide 36 专门警示：<strong>Instruction Stream Coherence</strong> 指同一 SIMD 向量组内各通道执行相同指令路径（无分支分歧），仅针对核内 SIMD；<strong>Cache Coherence</strong>（<a href="../10_cachecoherence/">Lecture 10</a>）指多核私有缓存对同一内存地址的值保持一致视图。两者毫无因果关系。</p>
  </div>
  <div class="compare-card">
    <h4>误区 2：误以为 SMT / 超线程能翻倍峰值算力</h4>
    <p>硬件多线程（含 Intel Hyper-Threading）<strong>不增加任何一条 ALU</strong>（Slide 59）。若单条计算密集型线程已打满 8 宽 SIMD 流水线，再塞入第二条同核 SMT 线程不仅无法提速，反而会因 L1/L2 缓存争抢导致吞吐轻微下降。</p>
  </div>
  <div class="compare-card">
    <h4>误区 3：指望用更多线程突破内存带宽上限</h4>
    <p>当程序处于带宽受限区（$\text{AI} < \text{AI}^*$）且片外总线已打满时，增加线程数只会加剧缓存抖动（每线程分到的 L1/L2 容量变小），反而放大主存流量、拉低实际吞吐。</p>
  </div>
  <div class="compare-card">
    <h4>误区 4：忽视硬件预取的负面副作用</h4>
    <p>预取器基于历史访存步长做投机预测。面对随机指针追逐（图遍历、哈希表探查）或极短循环，激进预取会搬入大量无用缓存行，同时造成<strong>带宽浪费</strong>与<strong>缓存污染</strong>。</p>
  </div>
  <div class="compare-card">
    <h4>误区 5：盲目展开循环触发 GPU 寄存器悬崖</h4>
    <p>激进循环展开或过多局部数组会推高每线程寄存器占用，导致 SM 可驻留 Warp 数跌破延迟隐藏阈值（甚至触发 Register Spilling 溢出到本地显存），性能不升反降。</p>
  </div>
  <div class="compare-card">
    <h4>误区 6：只看局部效率不看绝对吞吐</h4>
    <p>如 Slide 66 所示，向量乘法在 GTX 480 上仅发挥了 2.6% 的算力效率，但绝对运行速度仍比四核 CPU 快 7 倍。评估系统必须同时审视 Roofline 利用率与墙上时间（Wall-Clock Time）。</p>
  </div>
</div>

---

## 八、架构性能诊断实验与自测思考题

### 8.1 并行程序性能四步诊断实验清单

在动手优化 CMU 15-418 作业（或任何真实多核/GPU 核函数）之前，建议按以下正交顺序完成纸面定量建模与硬件剖析（可结合 [Lecture 08](../08_progperf2/) 与 [Lecture 09](../09_p_analysis/)）：

1. **测算 Roofline 上界**：统计核心循环单次迭代的 FLOPs 与片外 DRAM 读写字节数，计算 $\text{AI}$ 并对照目标芯片的 $\text{AI}^* = P_{\text{peak}} / B_{\text{mem}}$，第一时间判定程序是 **Bandwidth-Bound** 还是 **Compute-Bound**。
2. **核查 TLP 与超订状态**：确认活跃工作线程数是否匹配物理核数（计算密集型避免超订；访存密集型按 SMT/Warp 宽度充分暴露并发），检查是否存在线程全挤在同一核或跨 NUMA 节点。
3. **核查 SIMD 向量化与分歧率**：反汇编（`objdump -d`）或查看性能计数器，确认热循环是否真正发射了 `v*ps` / 满宽 Warp 指令，并评估关键 `if` 分支在同向量组内的一致性比例。
4. **核查延迟隐藏与片上工作集**：估算每个线程的寄存器占用与 L1/L2 工作集大小，检验是否达到 Little's Law 要求的在途访存量（$\text{BDP} = B_{\text{mem}} \times L_{\text{DRAM}}$），排查是否触发了 GPU 占用率悬崖或 L1 缓存容量抖动。

### 8.2 工程自测思考题（点击展开完整推导）

<details class="problem-details">
<summary>自测题 1：利特尔定律延迟隐藏与粗/细粒度多线程利用率定量推导</summary>
<div class="details-body" markdown="1">

**题目**：某单核处理器每连续执行 $T_{\text{run}} = 12$ 个时钟周期的算术指令，就会发起一次触发 $L_{\text{stall}} = 180$ 个时钟周期停顿的片外 DRAM 访存。假设所有线程彼此独立且主存带宽尚未饱和：

1. 若采用**细粒度交错多线程**（每周期零开销切换，$T_{\text{switch}} = 0$），最少需要多少个硬件线程才能让 ALU 达到 $100\%$ 饱和？此时单个线程完成一轮“计算 + 访存”的耗时相比独占该核时是否变长？若增加到 24 个线程又会怎样？
2. 若芯片每核仅提供 $N = 8$ 套硬件线程上下文（细粒度），稳态 ALU 利用率是多少？
3. 若改为**粗粒度事件触发多线程**，每次因停顿切换线程需要 $T_{\text{switch}} = 3$ 个周期冲刷并重填流水线，那么该核心最高可达的 ALU 利用率上限是多少？完全填满 180 周期停顿窗口至少需要多少个硬件线程？

---

**解析与推导**：

1. **细粒度零开销最小线程数**：
   代入利特尔定律闭环公式：
   $$N_{\min} = 1 + \left\lceil \frac{L_{\text{stall}}}{T_{\text{run}}} \right\rceil = 1 + \left\lceil \frac{180}{12} \right\rceil = 1 + 15 = \mathbf{16\text{ 个硬件线程}}$$
   - 当恰好取 $N = 16$ 时，单线程轮转周期为 $N \cdot T_{\text{run}} = 16 \times 12 = 192$ 周期，正好等于单线程独占核心时的 $T_{\text{run}} + L_{\text{stall}} = 12 + 180 = 192$ 周期，因此**临界点上单线程延迟并未拉长**。
   - 若继续增至 $N = 24$ 个线程，ALU 总吞吐仍维持 $100\%$，但单线程一轮耗时膨胀至 $24 \times 12 = 288$ 周期（延迟增加 $50\%$），多出的 96 周期均消耗在 `Runnable` 排队等待中。

2. **欠饱和状态（$N = 8$）的 ALU 利用率**：
   一轮 192 周期内，8 个线程依次贡献 $8 \times 12 = 96$ 个有效执行周期，其余 96 个周期所有线程均处于停顿态，核心空转：
   $$U(8) = \frac{N \cdot T_{\text{run}}}{T_{\text{run}} + L_{\text{stall}}} = \frac{8 \times 12}{12 + 180} = \frac{96}{192} = \mathbf{50\%}$$

3. **粗粒度多线程（$T_{\text{switch}} = 3$）**：
   每执行 12 周期有效计算必然付出 3 周期流水线冲刷气泡，因此单核利用率存在不可逾越的硬上限：
   $$U_{\max} = \frac{T_{\text{run}}}{T_{\text{run}} + T_{\text{switch}}} = \frac{12}{12 + 3} = \mathbf{80\%}$$
   每次轮换一个其他线程可填充 $T_{\text{run}} + T_{\text{switch}} = 15$ 周期的停顿时间，故覆盖 180 周期停顿至少需要：
   $$N_{\text{coarse, min}} = 1 + \left\lceil \frac{180}{12 + 3} \right\rceil = 1 + 12 = \mathbf{13\text{ 个硬件线程}}$$

</div>
</details>

<details class="problem-details">
<summary>自测题 2：32 宽 GPU Warp 控制流分歧效率与寄存器占用率悬崖</summary>
<div class="details-body" markdown="1">

**题目**：
1. 某 32 宽 GPU Warp 执行一段 `if / else` 分支：`if` 路径耗时 20 周期，`else` 路径耗时 4 周期。若某个 Warp 中仅有 4 条线程进入 `if` 路径，其余 28 条线程进入 `else` 路径，计算该分支块的 SIMD 通道有效利用率 $\eta_{\text{SIMD}}$。若输入元素彼此独立且进入 `if` 的概率为 $p = 1/8$，整条 Warp 恰好不发生任何分歧的概率是多少？
2. 某 GPU SM 拥有 **128 KB** 寄存器文件（32 位寄存器），Warp 宽度为 32，硬件调度器上限为 **48 个并发 Warp**。某核函数初版每线程消耗 28 个寄存器；程序员手动展开循环后，每线程寄存器消耗升至 40 个。分别计算优化前后的最大并发 Warp 数与硬件占用率（Occupancy），并分析为何“减少循环指令数”的优化可能反而拖慢程序。

---

**解析与推导**：

1. **Warp 分歧效率与无分歧概率**：
   已知 $W = 32$，$k = 4$，$W - k = 28$，$C_{\text{then}} = 20$，$C_{\text{else}} = 4$：
   $$\eta_{\text{SIMD}}(4) = \frac{4 \times 20 + 28 \times 4}{32 \times (20 + 4)} = \frac{80 + 112}{768} = \frac{192}{768} = \mathbf{25.0\%}$$
   哪怕 $87.5\%$ 的线程只需跑 4 周期短路径，整条 Warp 仍被迫为少数 4 条线程支付完整的 20 周期长路径成本，浪费了 $75\%$ 的算力。
   当每条通道独立以 $p = 0.125$ 命中 `if` 时，整条 Warp 完全一致的概率为：
   $$P(\text{coherent}) = 0.125^{32} + 0.875^{32} \approx 0 + 0.0139 = \mathbf{1.39\%}$$
   也就是说，超过 $98.6\%$ 的 Warp 都会触发分歧串行化！

2. **寄存器文件占用率悬崖计算**：
   SM 总 32 位寄存器数为 $\frac{128 \times 1024\text{ B}}{4\text{ B}} = 32,768$ 个。
   - **初版（28 寄存器/线程）**：每 Warp 需 $32 \times 28 = 896$ 个寄存器：
     $$N_{\text{warps, 1}} = \min\!\left(48,\; \left\lfloor \frac{32768}{896} \right\rfloor\right) = \mathbf{36\text{ Warps}} \implies \text{Occupancy} = \frac{36}{48} = \mathbf{75.0\%}$$
   - **展开后（40 寄存器/线程）**：每 Warp 需 $32 \times 40 = 1,280$ 个寄存器：
     $$N_{\text{warps, 2}} = \min\!\left(48,\; \left\lfloor \frac{32768}{1280} \right\rfloor\right) = \mathbf{25\text{ Warps}} \implies \text{Occupancy} = \frac{25}{48} \approx \mathbf{52.1\%}$$
   - **性能退化机理**：并发 Warp 数从 36 跌落至 25（降幅超 $30\%$），一旦该核函数处于访存延迟敏感区，较少的并发 Warp 无法填满数百周期的显存访存空窗，导致延迟隐藏失效，吞吐量不升反降。

</div>
</details>

<details class="problem-details">
<summary>自测题 3：Roofline 临界算术强度分析——`sinx` 需要展开多少项才能吃满 GPU 算力？</summary>
<div class="details-body" markdown="1">

**题目**：考察本讲核心案例 `sinx(N, terms, x, result)`（单精度 `float` 数组，$N = 10^8$，完全溢出缓存）。假设目标 GPU 单精度峰值算力 $P_{\text{peak}} = 10\text{ TFLOP/s}$，持续显存带宽 $B_{\text{mem}} = 1\text{ TB/s}$：

1. 计算该 GPU 的 Roofline 脊点 $\text{AI}^*$。
2. 对每个元素 `x[i]`，片外访存仅发生 1 次读 `x[i]`（4 B）和 1 次写 `result[i]`（4 B），所有中间变量均驻留寄存器。若循环前初始化耗费 2 FLOPs，内层 `for (int j=1; j<=terms; j++)` 每迭代执行 6 FLOPs，至少需要展开多少项 `terms`，`sinx` 才能从**带宽受限**跨越至**计算受限**？
3. 当 `terms = 3` 时，最高可达算力与计算单元利用率各是多少？此时把线程块数量翻倍能否提速？如果不能，应如何优化？

---

**解析与推导**：

1. **硬件脊点**：
   $$\text{AI}^* = \frac{P_{\text{peak}}}{B_{\text{mem}}} = \frac{10 \times 10^{12}\text{ FLOP/s}}{1 \times 10^{12}\text{ B/s}} = \mathbf{10\text{ FLOP/B}}$$

2. **跨越脊点所需的最小 `terms`**：
   单元素总片外流量为 $4\text{ B} + 4\text{ B} = 8\text{ B}$，总浮点运算量为 $2 + 6 \cdot \text{terms}$，故算术强度为：
   $$\text{AI}(\text{terms}) = \frac{2 + 6 \cdot \text{terms}}{8}$$
   令 $\text{AI}(\text{terms}) \ge 10$：
   $$2 + 6 \cdot \text{terms} \ge 80 \implies 6 \cdot \text{terms} \ge 78 \implies \text{terms} \ge \mathbf{13}$$
   只有当泰勒级数展开不少于 **13 项**时，`sinx` 才能摆脱显存带宽瓶颈、真正触及 10 TFLOP/s 的算力天花板。

3. **当 `terms = 3` 时的上限与优化路线**：
   - 算术强度：$\text{AI}(3) = \frac{2 + 6 \times 3}{8} = 2.5\text{ FLOP/B} < 10\text{ FLOP/B}$（严格**带宽受限**）；
   - 理论性能上限：$P_{\text{attained}} = 2.5 \times 1\text{ TB/s} = \mathbf{2.5\text{ TFLOP/s}}$，算力利用率仅 $\eta = \mathbf{25\%}$；
   - **优化判断**：只要现有线程数已满足 BDP 并打满 1 TB/s 显存总线，翻倍线程块**完全无效**。真正有效的加速路径是削减片外字节搬运——例如采用 `fp16`/`bf16` 将访存减半至 4 B/元素，或将 `sinx` 与上下游算子做**算子融合**（Kernel Fusion），把中间张量留在片上寄存器内而不写回主存。

</div>
</details>

<details class="problem-details">
<summary>自测题 4：BDP 在途流量估算与多核超订调度诊断（综合拓展）</summary>
<div class="details-body" markdown="1">

**题目**：
1. 某新一代 AI GPU 配备 HBM3e 显存，持续带宽 $B_{\text{mem}} = 4.0\text{ TB/s}$，片外显存平均访问延迟 $L_{\text{DRAM}} = 250\text{ ns}$。若单条 GPU 线程在停顿前最多发起 1 次 4 字节标量加载请求（且缓存全部缺失），估算打满 4.0 TB/s 显存带宽全芯片至少需要多少个**同时处于在途状态的访存字节**与**独立并发加载请求**？若每个请求合并为一个 128 B 缓存行事务，需要多少个并发缓存行事务？
2. 回到 Slide 81 的双物理核芯片（每核 2 路 SMT，共 4 套硬件上下文）。假设你运行一个需要每轮迭代执行全局屏障同步（`pthread_barrier_wait`）的纯计算密集型程序，分析启动 **2 线程、4 线程、5 线程** 三种配置下的吞吐表现与延迟风险。

---

**解析与推导**：

1. **HBM3e 带宽-延迟积（BDP）计算**：
   - 所需瞬时在途字节数：
     $$\text{Bytes-in-Flight} = B_{\text{mem}} \times L_{\text{DRAM}} = 4.0 \times 10^{12}\text{ B/s} \times 250 \times 10^{-9}\text{ s} = 1.0 \times 10^6\text{ B} = \mathbf{1.0\text{ MB}}$$
   - 若按 4 B 单线程标量加载计算，需高达 $10^6 / 4 = \mathbf{250,000}$ 条并发在途加载请求（这也是现代 GPU 单片驻留数十万并发线程的物理根源！）；
   - 若通过合并访存（Memory Coalescing）将相邻 32 个线程的 4 B 访问合并为 128 B 缓存行事务，则需 $\lceil 10^6 / 128 \rceil = \mathbf{7,813}$ 个并发在途缓存行事务。

2. **双物理核 × 2 路 SMT 上的线程数诊断**：
   - **2 线程（最优）**：OS 将两线程分派至 Core 0 与 Core 1，各独享 100% 标量/SIMD 流水线与私有 L1/L2，达到满额 $2\times$ 吞吐且屏障同步无排队偏斜；
   - **4 线程（填满 SMT）**：由于负载是**纯计算密集型**（极少 DRAM 停顿），每核仅有一套执行单元，SMT 无法带来额外算力收益，反而平分 L1/L2 缓存并引入屏障同步开销，吞吐通常持平或略低于 2 线程；
   - **5 线程（灾难性超订）**：硬件仅 4 套上下文，必有 1 个线程被 OS 挂起。一旦先跑完的 4 个线程抵达屏障并采用自旋等待（Busy-Wait），它们会死占全部物理核直到毫秒级时间片耗尽，被挂起的第 5 个线程迟迟无法执行，引发**屏障护航效应**，端到端耗时可能飙升数倍。

</div>
</details>

---

**延伸阅读与后续衔接**：掌握本讲的四大硬件支柱后，下一讲 [Lecture 04：并行编程抽象](../04_progmodels/) 将揭示软件如何通过 ISPC、Pthreads/OpenMP 与 MPI 精准驾驭这些硬件资源；[Lecture 05：GPU 架构与 CUDA 编程](../05_cuda_programming/) 将把 SM、Warp 分歧与寄存器占用率落到真实 CUDA 代码优化中。
