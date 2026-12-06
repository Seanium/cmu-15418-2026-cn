在 [Lecture 01](../01_whyparallelism/) 中，我们从 Dennard 缩放失效与 CMOS 功耗墙的物理规律出发，看到了处理器被迫走向多核与异构的宏观宿命。本讲（Lecture 02）则直接剖开现代高性能 CPU 单核内部的微架构黑盒：硬件究竟如何借助**流水线**、**超标量**、**动态乱序执行**（Out-of-Order Execution, OoO）与**分支投机**，在维持单线程顺序假象的前提下榨干每一丝**指令级并行**（Instruction-Level Parallelism, ILP）？以及，为什么这套精妙绝伦的动态调度引擎最终会在宽度 $W > 6\text{--}8$ 时撞上无情的 $O(W^2)$ 复杂度墙，迫使整个计算产业把显式并行的接力棒交给多核与 GPU 程序员？

<div class="guide-hero-grid">
  <div class="guide-card accent-blue">
    <div class="guide-card-title">核心问题</div>
    <p>在不改动串行程序语义的前提下，CPU 硬件如何自动发现独立指令并并发执行？它的物理与算力边界在哪里？</p>
  </div>
  <div class="guide-card accent-green">
    <div class="guide-card-title">贯穿样本</div>
    <p>5 指令 ARM 多项式求值循环 <code>poly()</code>：从单周期 0.25 IPC，经流水线、数据流、2-wide 超标量 OoO 一路剖析到结构冒险退化。</p>
  </div>
  <div class="guide-card accent-amber">
    <div class="guide-card-title">工程模型</div>
    <p>牢记现代 OoO 性能双界公式 $T_{\text{iter}} \ge \max(T_{\text{latency}}, T_{\text{throughput}})$，先诊断瓶颈归属再动刀改写代码。</p>
  </div>
  <div class="guide-card accent-red">
    <div class="guide-card-title">架构转折</div>
    <p>同拍依赖检查、唤醒 CAM、多端口物理寄存器堆与旁路网络均按 $O(W^2)$ 膨胀，单核 ILP 收益枯竭直接催生多核与 GPU 时代。</p>
  </div>
</div>

---

## 一、核心脉络与直觉建立：隐式 ILP 的本质与体系结构分野

### 1.1 为什么存在如此多处理器？隐式 ILP 与显式并行的硅片博弈

加速任何程序的本质都可以归结为同一套三步法：**找到相互独立的工作 $\to$ 并行执行它们 $\to$ 收获加速比**。现实世界中之所以演化出 CPU、GPU、FPGA 与专用网络/AI 芯片等多种形态，并非厂商刻意标新立异，而是因为不同架构对以下两个第一性原理问题给出了截然相反的工程回答：

1. **并行性在哪里**（Where is the parallelism）？是隐藏在单条指令流内部的细粒度指令级并行，还是跨越成千上万个元素/线程的粗粒度数据与线程并行？
2. **由谁来发现并行性**（Whose job is it to find parallelism）？是把重担压给芯片上的复杂硬件动态调度器，还是交给程序员与编译器通过软件显式声明？

![Slide 2：多类处理器硬件形态对比——通用 CPU（Intel Core i7）、GPU、FPGA（Intel Stratix 10）与可编程网络交换机芯片，引出不同处理器架构的设计目标与本质分野](/assets/images/02_ilp_s02.png)

将课件中相隔二十年的两张标志性芯片版图——**Intel Pentium 4 Northwood**（2002）与 **NVIDIA H100**（2022）——并置观察，即可一眼看穿晶体管预算分配的底层哲学差异：

| 体系结构维度 | 现代通用 CPU（如 Pentium 4 / Core / Zen） | 现代众核 GPU（如 NVIDIA H100） |
| :--- | :--- | :--- |
| **目标工作负载** | 串行或少线程代码，控制流复杂、延迟敏感 | 海量独立计算任务（Embarrassingly Parallel）、吞吐优先 |
| **并行性形态** | **隐式、细粒度 ILP**：ISA 维持单线程顺序语义 | **显式、粗粒度 TLP 与 DLP**：软件通过线程块与 Warp 显式暴露 |
| **调度责任方** | **硬件动态调度**：硬件实时追踪依赖、重命名与投机执行 | **软件显式并行**：程序员与编译器组织数据并行与访存局部性 |
| **硅片面积去向** | 绝大部分晶体管用于**调度、投机与缓存**（分支预测、RAT、发射队列、ROB、多层大 Cache），真正执行算术运算的 ALU 面积占比极小 | 绝大部分硅片直接堆砌**算术执行单元**（FP32/FP64/Tensor Core），其余面积服务于高带宽 HBM 内存与 NVLink/PCIe I/O，而非复杂乱序调度 |
| **核心规模与编程成本** | 核心少（数个至数十个大核），串行软件无需改写即可获益 | 执行通道极多（数千个轻量化通道），但编写高效率并行软件门槛高 |

### 1.2 ISA 与微架构契约：顺序假象下的并发魔法

理解现代 CPU 一切微架构复杂性的起点，是清晰划分软硬件接口边界（Slide 23）：

<div class="intuition-box" markdown="1">
<div class="box-label">核心契约</div>

$$\text{Arch (ISA)} : \mu\text{Arch (Microarchitecture)} \;\;::\;\; \text{Interface} : \text{Implementation}$$

**指令集体系结构**（ISA，如 x86-64 或 ARM）是硬件对软件签下的功能契约：它只规定每条指令的输入输出语义与**按程序顺序、一次执行一条**的对外行为，而不规定芯片内部如何执行。**微架构**（$\mu\text{Arch}$）则是隐藏在契约之下的具体电路实现——它可以在芯片内部同时让数百条指令流水化、超标量、乱序甚至跨分支投机执行，只要最终暴露给程序员的寄存器值、内存状态与异常现场，与严格顺序执行**逐比特等价**。
</div>

### 1.3 贯穿全讲的解剖样本：多项式求值 `poly()`

为了将抽象机制落到逐周期的硬件动作，本讲全程使用一个极简但五脏俱全的 C 函数——多项式求值 `poly()`（Slides 15–22）：

```c
int poly(int *coef, int terms, int x) {
    int power = 1;
    int value = 0;
    for (int j = 0; j < terms; j++) {
        value += coef[j] * power;
        power *= x;
    }
    return value;
}
```

将其编译为 ARM 汇编后，函数由 **Preamble**（初始化）、**Iteration**（循环体 `.L3`）与 **Fini**（收尾返回）三段组成。寄存器分配为 `r0 = value`、`r1 = &coef[terms]`、`r2 = x`、`r3 = &coef[j]`、`r4 = power`、`r5 = coef[j]`。真正决定大数组运行耗时的热循环 `.L3` 仅包含 **5 条指令**：

```arm
.L3:
    ldr  r5, [r3], #4      ; 双操作：r5 <- Memory[r3]; r3 <- r3 + 4（加载 coef[j] 并推进指针）
    cmp  r1, r3            ; 比较 r1 与 r3，更新条件标志位 NZCV（判断 j < terms）
    mla  r0, r4, r5, r0    ; 乘加指令：r0 <- r4 * r5 + r0（value += power * coef[j]）
    mul  r4, r2, r4        ; 乘法指令：r4 <- r2 * r4（power *= x）
    bne  .L3               ; 若不相等则跳回 .L3（循环体 5 条指令中含 1 条分支）
```

这里必须区分两个极易混淆的概念：**静态指令布局**（Static Instruction Sequence，内存中 `.L3` 后紧挨着 `pop {r4, r5}` 与 `bx lr`）与**动态指令流**（Dynamic Instruction Stream，调用 `poly(A, 3, x)` 时 CPU 实际将 `.L3` 连续展开执行 3 遍）。硬件微架构真正调度的是不断涌入前端的动态指令流，而控制冒险恰恰源于前端在跳转前只能先看见静态布局中的下一条指令。

### 1.4 知识图谱：单核 ILP 演进与多核转向

```text
  [1] 简单顺序单核 (1 instr / 4 ns, 75% 硬件空闲)
       │  引入时间重叠：将单条指令拆分为 N 个均衡流水级
       ▼
  [2] 顺序流水线 (Pipelining, 理想加速 N×, 实用上限 N ≈ 15)
       │  遭遇数据冒险 (Stall/Forwarding) 与控制冒险 (Flush/分支预测)
       │  瓶颈：1-wide 吞吐上限 IPC <= 1，且对静态指令排布高度敏感
       ▼
  [3] 超标量乱序执行 (Superscalar OoO + Register Renaming + ROB + Speculation)
       │  在顺序前端与顺序提交之间封装硬件数据流引擎，打破 WAR/WAW 与顺序发射枷锁
       │  性能由双界模型决定：T_iter >= max(Latency Bound, Throughput Bound)
       ▼
  [4] ILP 扩展墙 (W > 6–8 时依赖检查、唤醒 CAM、PRF 与旁路网络呈 O(W²) 爆炸)
       │  收益递减 (Pollack 法则: Perf ∝ sqrt(Area)) + 功耗密度墙
       ▼
  [5] 体系结构范式转移：多核 CPU + SIMD 向量化 + 众核 GPU (见 Lecture 03 & 05)
```

---

## 二、流水线、三大冒险与分支投机的定量分析

### 2.1 流水线的延迟—吞吐权衡与深度上限

将一条指令的执行划分为 **Fetch**（取指）、**Decode**（译码与读源寄存器）、**Execute**（运算/访存）与 **Commit**（写回寄存器/内存）4 个阶段，假设每阶段耗时 $t_{\text{stage}} = 1\text{ ns}$，寄存器锁存与时钟偏斜开销为 $t_{\text{latch}}$：

- **非流水化顺序 CPU**：每次仅处理一条指令，单指令延迟 $L_{\text{seq}} = N \cdot t_{\text{stage}} = 4\text{ ns}$，吞吐率 $\Theta_{\text{seq}} = \frac{1}{4}\text{ instr/ns}$，任何时刻都有 $1 - \frac{1}{N} = 75\%$ 的电路处于空转浪费状态。
- **理想 $N$ 级流水线 CPU**：每周期启动一条新指令，单条指令延迟不但不会降低，反而因级间锁存略微增加为 $L_{\text{pipe}} = N \cdot (t_{\text{stage}} + t_{\text{latch}})$；但系统吞吐率跃升至：

$$\Theta_{\text{pipe}} = \frac{1}{t_{\text{stage}} + t_{\text{latch}}} \implies \text{Speedup} = \frac{\Theta_{\text{pipe}}}{\Theta_{\text{seq}}} = \frac{N \cdot t_{\text{stage}}}{t_{\text{stage}} + t_{\text{latch}}} \xrightarrow{t_{\text{latch}} \ll t_{\text{stage}}} N$$

然而现实中的现代处理器流水线深度几乎都稳定在 $N \approx 14\text{--}18$ 级（Slide 64 指出约在 $N \approx 15$ 触顶），绝非越深越好。四大硬约束共同锁死了深度上限：

1. **锁存开销不可无限压缩**：当 $t_{\text{stage}}$ 切得极细时，触发器建立/保持时间与时钟偏斜 $t_{\text{latch}}$ 成为周期的主导项，频率增益趋零；
2. **前递网络复杂度激增**：随着 Execute/Mem 级数增加，全连接旁路多路复用器与长连线电容膨胀，反过来拉长时钟周期；
3. **动态功耗墙**：$P_{\text{dyn}} = \alpha C V^2 f$，强行用超深流水线拉高频（例如 31 级的 Intel Pentium 4 Prescott）会导致功耗与热密度失控；
4. **分支误预测冲刷惩罚线性放大**：流水线越深，猜错一次分支浪费的周期数越惨重。

### 2.2 三类数据依赖、数据冒险与前递机制

设在程序顺序中指令 $I_1$ 先于 $I_2$ 执行，用 $R(I)$ 和 $W(I)$ 分别表示指令 $I$ 读取和写入的架构寄存器集合。指令间存在三类数据依赖，深刻区分**真依赖**与**虚假依赖**是理解后续乱序执行的钥匙：

| 依赖类型 | 形式化条件 | 物理本质 | 在 `poly()` 中的具体实例 | 硬件/软件化解手段 |
| :--- | :--- | :--- | :--- | :--- |
| **RAW（写后读）** | $W(I_1) \cap R(I_2) \neq \varnothing$ | **真依赖**（Flow Dependence），代表真实数据流，无法靠重命名消除 | `ldr` 写 `r3` $\to$ `cmp` 读 `r3`；`ldr` 写 `r5` $\to$ `mla` 读 `r5`；`mla` 写 `r0` $\to$ 下轮 `mla` 读 `r0` | **前递**（Forwarding）缩短等待；若形成跨迭代环，只能通过算法改写（如多路累加器）破环 |
| **WAR（读后写）** | $R(I_1) \cap W(I_2) \neq \varnothing$ | **虚假依赖**（Name Dependence），仅因架构寄存器名复用引起 | 同轮 `mla` 读 `r4` 先于 `mul` 写 `r4`；跨轮 `mla_0` 读 `r5` 先于 `ldr_1` 写 `r5` | **硬件寄存器重命名**（RAT + PRF）彻底消除 |
| **WAW（写后写）** | $W(I_1) \cap W(I_2) \neq \varnothing$ | **虚假依赖**（Name Dependence），两条指令先后写入同名寄存器 | `mul_0` 与 `mul_1` 同写 `r4`；`ldr_0` 与 `ldr_1` 同写 `r5, r3` | **硬件寄存器重命名** + **ROB 顺序提交**彻底消除 |

在简单顺序流水线中，面对 `ldr r5, [r3], #4` 后紧跟 `cmp r1, r3` 的 RAW 冒险：
- **朴素停顿（Stalling）**：检测到冲突后向流水线注入气泡（Bubble / NOP），迫使 `cmp` 等待 `ldr` 完成 Commit 写回寄存器后再继续（Slides 48–53），导致并发度从 4 条骤降为 3 条。注意，对于除法或 L3 Cache Miss 等长延迟指令，停顿依然无法彻底避免。
- **数据前递（Forwarding / Bypassing）**：仔细观察数据产生时刻——`r3 + 4` 在 `ldr` 的 **Execute 阶段末**就已经算出来了，完全没必要苦等 Commit！通过专用旁路导线将 Execute 输出直接送入下一拍 `cmp` 的 Execute 输入端（Slide 54），即可零气泡消除该停顿。

除了数据冒险，处理器还面临**控制冒险**（分支目标未决）与**结构冒险**（功能单元或发射端口被占满）。

### 2.3 控制冒险与分支误预测 CPI 惩罚公式推导

在 `poly()` 中，静态内存布局里 `bne .L3` 后面紧跟着 `pop {r4, r5}` 和 `bx lr`。如果前端机械地顺序预取下一地址（Fall-through），等到 `bne` 在 Execute 阶段发现循环尚未结束、需要跳转回 `.L3` 时，流水线里已经涌入了错误的 `pop` 与 `bx`（Slides 58–61），处理器只能触发**流水线冲刷**（Pipeline Flush），丢弃全部错误指令并重新从 `.L3` 取指。

现代 CPU 绝不坐等分支解析，而是采用**分支投机**（Speculation）：在 **Fetch 阶段**——甚至在指令尚未译码、CPU 根本不知道它是不是分支之前——就通过分支目标缓冲器（BTB）与动态分支预测器（如 TAGE）猜测跳转方向与目标地址，准确率通常超过 $95\%$（Slide 63）。

然而一旦预测失败，仍需付出高昂的冲刷代价。设：
- $\text{CPI}_{\text{ideal}} = \frac{1}{W}$：$W$-wide 理想超标量在无分支失误时的每指令周期数；
- $f_{\text{br}}$：动态指令流中分支指令占比（通用整数程序约 $15\%\text{--}20\%$；`poly()` 循环 5 条指令含 1 条 `bne`，故 $f_{\text{br}} = 0.20$）；
- $p_{\text{miss}} = 1 - \text{Accuracy}$：分支误预测率；
- $D_{\text{pipe}}$：分支误预测冲刷惩罚周期数（从取指到分支解析重定向的流水深度）。

平均每条指令因分支冲刷分摊的额外停顿周期为 $f_{\text{br}} \cdot p_{\text{miss}} \cdot D_{\text{pipe}}$，由此得到核心定量方程：

$$\text{CPI} = \text{CPI}_{\text{ideal}} + f_{\text{br}} \cdot p_{\text{miss}} \cdot D_{\text{pipe}}, \qquad \text{IPC}_{\text{eff}} = \frac{1}{\dfrac{1}{W} + f_{\text{br}} \cdot p_{\text{miss}} \cdot D_{\text{pipe}}}$$

固定 $f_{\text{br}} = 0.20$，定量对比不同机器宽度与流水深度在误预测率恶化时的性能坍塌：

| 处理器配置 | $\text{CPI}_{\text{ideal}}$ | $D_{\text{pipe}}$ | $p_{\text{miss}} = 1\%$（99% 预测率） | $p_{\text{miss}} = 5\%$（95% 预测率） | $p_{\text{miss}} = 20\%$（随机数据分支） |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **1-wide, 4 级浅流水** | $1.00$ | $3$ | $\text{CPI}=1.006$（IPC $0.99$） | $\text{CPI}=1.030$（IPC $0.97$） | $\text{CPI}=1.120$（IPC $0.89$） |
| **4-wide, 15 级现代 OoO** | $0.25$ | $15$ | $\text{CPI}=0.280$（IPC $3.57$） | $\text{CPI}=0.400$（IPC $2.50$，跌 $37.5\%$） | $\text{CPI}=0.850$（IPC $1.18$，跌 $70.6\%$） |
| **4-wide, 30 级超深流水** | $0.25$ | $30$ | $\text{CPI}=0.310$（IPC $3.23$） | $\text{CPI}=0.550$（IPC $1.82$，跌 $54.5\%$） | $\text{CPI}=1.450$（IPC $0.69$，跌 $82.8\%$） |

<div class="callout" markdown="1">
<strong>工程警示（Pitfall）：越宽越深的处理器，越害怕不可预测分支！</strong><br/>
上表揭示了一个反直觉的阿姆达尔放大效应：由于 $\text{CPI}_{\text{ideal}} = 1/W$ 被压得极小，哪怕预测准确率高达 $95\%$，4-wide 15 级乱序核的有效 IPC 也会暴跌近四成。正如 Slide 93 特别警告的 **Big Caveat**：一旦热循环包含基于随机数据的条件判断（例如未排序数组上的 `if (a[i] < threshold)`），前端将持续遭遇取指冲刷停顿，再庞大的乱序执行引擎也无米下锅。此时必须改用**无分支编程**（Branchless / 条件传送指令 `cmov` / 位掩码）或先排序再处理。
</div>

顺便指出 Slide 65 的现实背景：**简单顺序流水线**对静态指令编排极其敏感，需要编译器针对特定型号做精细调度甚至手写汇编；但今天除了极低功耗嵌入式微控制器外，几乎所有现代 CPU（包括手机移动端大核）都已采用**乱序执行微架构**。

---

## 三、数据流引擎与超标量乱序执行（OoO）微架构深度剖析

### 3.1 从程序顺序到理想数据流：为什么 `poly()` 的极限是 3 周期/迭代？

顺序流水线的最大枷锁在于：它强迫无关指令排队等待前面尚未就绪的指令。如果彻底抛开静态程序顺序与寄存器名复用，只保留**真数据依赖**（RAW），程序就化作一张有向无环**数据流图**（Dataflow Graph，Slides 67–69）。

采用课件 Slide 70 设定的理想机器参数（无限执行单元、完美调度与分支预测），各指令执行延迟为：
- `ldr` = **2 周期**，`mul` = **2 周期**
- `cmp` = **1 周期**，`bne` = **1 周期**
- `mla` = **3 周期**

观察下方 Slide 78 的 16 周期理想数据流展开图，可以发现 4 个极其清晰的结构特征：
1. **第 1 列（`ldr` 链）与第 4 列（`mul` 链）同步起步**：第 0 轮红色 `mul` 只依赖初始值 `r4 = 1` 与常量 `r2 = x`，与 `ldr` 毫无 RAW 依赖，因此在第 1–2 周期就能与 `ldr` 同时起跑！随后跨迭代的 `ldr`（经 `r3`）和 `mul`（经 `r4`）各自以 **2 周期/迭代** 的节奏紧贴前冲。
2. **中间列（`cmp` 与 `bne`）紧随 `ldr`**：每轮 `ldr` 完成后的下一周期立即执行 `cmp`（1 周期），再下一周期执行 `bne`（1 周期），完全不阻塞计算主干。
3. **关键路径列（`mla` 链）成为唯一减速带**：第 0 轮红色 `mla` 在第 3 周期拿到红色 `ldr` 的 `r5` 后启动，占据第 3–5 周期；第 1 轮橙色 `mla` 尽管在第 4 周期末就备齐了橙色 `ldr`（C3–C4）和红色 `mul`（C1–C2），却必须苦等红色 `mla` 在第 5 周期末交出更新后的累加值 `r0`，于是只能在第 6–8 周期运行；第 2 轮黄色 `mla` 在第 9–11 周期运行……
4. **跨迭代拉开时间差**：由于 `ldr` 和 `mul` 每轮只需 2 周期而 `mla` 需要 3 周期，`ldr` 与 `mul` 迭代波前会不断甩开 `mla`——这也意味着真实硬件需要足够大的缓冲窗口来暂存提前算出的系数与幂次！

![Slide 78：多项式求值循环的理想数据流执行时序图（第 1–16 周期）——不同颜色代表连续迭代，ldr（2 周期）与 mul（2 周期）各自以 2 周期节奏并行前推，唯一串行瓶颈是每轮 3 周期的 mla 累加依赖链](/assets/images/02_ilp_s78.png)

由此得出 Slide 79 的核心结论：理想数据流下 `poly()` 的稳态速度为 **3 周期/迭代**，每周期执行指令数 $\text{IPC} = 5 / 3 \approx \mathbf{1.67}$（相比完美 1-wide 顺序流水线的 $\text{IPC} = 1.0$ 提升 $67\%$）。瓶颈是跨迭代的 `mla -> mla` 真依赖链——这类程序被称为**延迟受限**（Latency-Bound）。

### 3.2 现代超标量乱序（OoO）处理器微架构全景

为了在真实硅片上既实现接近数据流的乱序并发，又对外守住 ISA 顺序语义契约，现代 CPU 采用了经典的**顺序前端 — 乱序执行核心 — 顺序提交后端**三明治架构（Slides 81–83, 92）：

```text
  ======================= IN-ORDER FRONT-END (W-wide) ========================
  +----------------------+    +--------------------+    +--------------------+
  |  Fetch & Speculate   |--->|  Decode (W-wide)   |--->|  Rename (W-wide)   |
  |  PC + I-Cache        |    |  ISA -> micro-ops  |    |  Frontend RAT +    |
  |  BTB + Branch Pred.  |    |  (arch src / dst)  |    |  Free List (PRF)   |
  +----------------------+    +--------------------+    +---------+----------+
             ^                                                    |
             | Redirect PC & Restore RAT on Mispredict / Trap     | Renamed uops
             |                                                    | (WAR / WAW 彻底消除)
             |            +---------------------------------------+-----------------+
             |            |                                       |                 |
             |            v                                       v                 v
             |   +-------------------+                 +-------------------+  +-----------+
             |   | Issue Queue (IQ)  |                 | Reorder Buffer    |  | Load/Store|
             |   | / Reserv. Station |                 | (ROB, Ring FIFO)  |  | Queue LSQ |
             |   | [src1_tag, rdy1,  |                 | Head -> ... Tail  |  | Mem Order |
             |   |  src2_tag, rdy2,  |                 | Program Order &   |  | St -> Ld  |
             |   |  dst_preg, rob_id]|                 | Exception / Br    |  | Forward   |
             |   +--------+----------+                 +---------+---------+  +-----+-----+
             |            |  Wakeup (CAM) & Select               ^                  |
             |  ==========|=== OUT-OF-ORDER ENGINE (M-wide) =====|==================|====
             |            v                                      | Complete         |
             |   +-------------------+    +-------------------+  | (mark ROB ready) |
             |   | Physical Register |--->| Functional Units  |--+                  |
             |   | File (PRF, >>Arch)|    | ALU | Mult | AGU  |<--------------------+
             |   +--------^----------+    +---------+---------+
             |            |                         |
             |            +--- Bypass / CDB --------+ (广播 dst_preg 标签唤醒 IQ，
             |                 (唤醒等待中的指令)        并将结果直接前递给 Execute 输入)
             |
             |  ================== IN-ORDER BACK-END (W-wide) =======================
             |                                         | ROB Head Completed & No Exception
             |                                         v
             |                            +--------------------------+
             +----------------------------|  Retire / Commit         |
               Flush younger ROB entries  |  1. 更新 Arch RAT        |
               on Branch Mispredict/Trap  |  2. 回收旧物理寄存器      |
                                          |  3. 释放 Store 写入 L1D  |
                                          +--------------------------+
```

这套数据通路依赖四大核心硬件机制严丝合缝地协同运转：

1. **寄存器重命名（Register Renaming：Frontend RAT + PRF）**：
   ARM 仅提供 16 个通用架构寄存器，循环迭代反复覆写 `r0, r3, r4, r5`，制造出密密麻麻的 WAR 与 WAW 虚假依赖。现代处理器内部配备容量庞大得多的**物理寄存器堆**（PRF，通常 180–500+ 个）与**前端寄存器别名表**（Frontend RAT）。在 Rename 阶段，每条指令原子执行两步：① 查当前 Frontend RAT，把所有**源架构寄存器**替换为对应的**物理寄存器标签**（精准锁定真正的 RAW 生产者）；② 为每个**目的架构寄存器**从 Free List 分配一个**全新物理寄存器**，立刻更新 Frontend RAT，并把被覆写的**旧物理寄存器号**记入 ROB 条目中。自此，所有在途指令的写入目标绝不撞车，**WAR 与 WAW 虚假依赖被一次性消灭**。
2. **Tomasulo 动态调度（发射队列 IQ + 公共数据总线 CDB）**：
   重命名后的微操作进入**发射队列 / 保留站**（Issue Queue / Reservation Station），不再受静态顺序束缚，只盯住两个源操作数标签的 Ready 位。每当功能单元即将算完，目的物理寄存器标签通过广播总线（经典 Tomasulo 算法中的 **Common Data Bus, CDB**）向 IQ 所有条目发起内容寻址比对（Wakeup CAM）；一旦某条目源操作数全部就绪，仲裁树（Select Tree）在对应功能单元空闲时立即发射执行。
3. **重排序缓冲区（ROB）与精确异常（Precise Exceptions）**：
   指令在派发时严格按程序顺序进入环形队列 **ROB 尾部**；乱序执行完毕后仅置位 `Completed`（及可能触发的异常/分支误预测标记），绝不立即改变架构可见状态或向缓存提交 Store。只有当指令推进到 **ROB 头部**且无异常时，才按严格程序顺序 **Commit / Retire**：更新架构级 **Arch RAT**、将 ROB 中记录的旧物理寄存器归还 Free List，并允许 Store 落盘至数据缓存。如果某条乱序指令（如提前执行的 `ldr`）触发缺页异常，它只在 ROB 内做标记；直到它到达 ROB 头部时，硬件才清空其后全部年轻指令、用完全干净的 Arch RAT 瞬间覆写回 Frontend RAT 并陷入操作系统——若它前面的分支其实预测错了，这条缺页指令甚至会在到达 ROB 头部前被直接冲刷，绝不会产生幽灵异常！
4. **访存队列（LSQ）与内存歧义消解**：
   寄存器依赖可在 Rename 阶段通过编号静态识别，但内存地址直到 Execute 阶段算完才揭晓。**Load/Store Queue**（LSQ）负责维护在途访存的程序序：新 Load 必须与更老的在途 Store 进行地址比对，若地址重叠则通过 **Store-to-Load Forwarding** 直接取数，防止绕过未提交写操作读到陈旧数据。

### 3.3 为什么 1-wide OoO 毫无加速？2-wide 超标量 OoO 逐周期追踪

课件 Slides 84–91 故意设置了一个极具启发性的思维陷阱：如果我们给单发射（1-wide）处理器加上乱序指令缓冲，执行 `poly()` 会变快吗？答案是**完全不会**！因为前端每拍最多取 1 条、执行级每拍最多做 1 条、提交级每拍最多退 1 条，机器被宽度死死钉在 $\text{IPC} \le 1$ 上（Throughput-Limited）。**乱序执行必须与超标量（Superscalar，宽度 $W > 1$）结合，才能突破 $\text{IPC} = 1$ 的天花板！**

下面我们逐拍还原 Slide 100 与 Slide 103 展示的 **2-wide 前端 / 3-wide 通用乱序执行 / 2-wide 提交**机器运行 `poly()` 连续两轮迭代（$j=0$ 红色、$j=1$ 橙色，共 10 条动态指令）的完整生命周期，并显式标出底层 RAT 重命名过程（初始映射：`r0->p0, r1->p1, r2->p2, r3->p3, r4->p4, r5->p5, NZCV->pf0`）：

| ROB# | 迭代 | 原始 ARM 指令 | 重命名后微操作（RAT 更新） | 破除的虚假依赖 / 保留的真依赖 | F&D (2-wide) | Execute (3 通道) | 完成 / 广播 | Commit (2-wide) |
| :---: | :---: | :--- | :--- | :--- | :---: | :---: | :---: | :---: |
| **#0** | $j=0$ | `ldr r5, [r3], #4` | `p6 <- Mem[p3]; p7 <- p3+4` (`r5->p6, r3->p7`) | 读初始 `p3` | **C1** | 通道 1: **C2–C3** | C3 末 | **C4** |
| **#1** | $j=0$ | `cmp r1, r3` | `pf1 <- cmp(p1, p7)` (`NZCV->pf1`) | RAW: 等 #0 的 `p7` | **C1** | 通道 1: **C4** | C4 末 | **C5** |
| **#2** | $j=0$ | `mla r0, r4, r5, r0` | `p8 <- p4 * p6 + p0` (`r0->p8`) | RAW: 等 #0 的 `p6`（读旧 `p4, p0`） | **C2** | 通道 2: **C4–C6** | C6 末 | **C7** |
| **#3** | $j=0$ | `mul r4, r2, r4` | `p9 <- p2 * p4` (`r4->p9`) | **破除与 #2 在 `r4` 的 WAR**，抢先乱序发射 | **C2** | 通道 3: **C3–C4** | C4 末 | **C7**（在 ROB 等 #2） |
| **#4** | $j=0$ | `bne .L3` | `branch(pf1)`（投机预测 Taken） | RAW: 等 #1 的 `pf1` | **C3** | 通道 1: **C5** | C5 末 | **C8**（等 #2, #3） |
| **#5** | $j=1$ | `ldr r5, [r3], #4` | `p10 <- Mem[p7]; p11 <- p7+4` (`r5->p10, r3->p11`) | RAW: 等 #0 的 `p7`；**破除与 #2 的 WAR 及与 #0 的 WAW** | **C3** | 通道 3: **C5–C6** | C6 末 | **C8** |
| **#6** | $j=1$ | `cmp r1, r3` | `pf2 <- cmp(p1, p11)` (`NZCV->pf2`) | RAW: 等 #5 的 `p11`；**破除 `NZCV` 的 WAR/WAW** | **C4** | 通道 3: **C7** | C7 末 | **C9** |
| **#7** | $j=1$ | `mla r0, r4, r5, r0` | `p12 <- p9 * p10 + p8` (`r0->p12`) | RAW: 等 #3(`p9`), #5(`p10`), **#2(`p8` 关键路径)** | **C4** | 通道 2: **C7–C9** | C9 末 | **C10** |
| **#8** | $j=1$ | `mul r4, r2, r4` | `p13 <- p2 * p9` (`r4->p13`) | RAW: 等 #3(`p9`)；**破除与 #7 的 WAR 及与 #3 的 WAW** | **C5** | 通道 1: **C6–C7** | C7 末 | **C10**（在 ROB 等 #7） |
| **#9** | $j=1$ | `bne .L3` | `branch(pf2)`（投机预测 Taken） | RAW: 等 #6 的 `pf2` | **C5** | 通道 3: **C8** | C8 末 | **C11** |

对照下面两张原版课件时序图，仔细体味追踪表中肉眼可见的**四个教科书级微架构细节**：

1. **乱序发射打破 WAR**：`ROB#3`（红色 `mul`）在第 2 周期译码后，第 3 周期立即在通道 3 启动并写入全新物理寄存器 `p9`——此时更老的 `ROB#2`（红色 `mla`）要到第 4 周期才开始读取旧物理寄存器 `p4`！
2. **物理版本共存打破 WAW**：`ROB#5`（橙色 `ldr`）在第 5–6 周期抢先写入 `p10/p11`，`ROB#8`（橙色 `mul`）在第 6–7 周期抢先写入 `p13`，而此时第 0 轮的 `mla` 与 `mul` 甚至还没提交！PRF 内部同时存活着 `r4` 与 `r5` 的多个时间快照。
3. **第 6 周期的空提交拍（ROB 头阻塞）**：请注意 `02_ilp_s103.png` 最底部 Commit 行的第 6 列是**空白的**！尽管 `ROB#3`（`mul_0`）早在 C4 末算完、`ROB#4`（`bne_0`）在 C5 末算完，它们却全被堵在 ROB 中等待更老的头指令 `ROB#2`（`mla_0`，C6 末才完成）。
4. **2-wide 批量退休与稳态追平理想数据流**：一旦 `mla_0` 在 C6 末完成，2-wide 提交级立刻在 C7 一口气退休 `(#2, #3)`，C8 退休 `(#4, #5)`，C9 退休 `#6`，C10 退休 `(#7, #8)`，C11 退休 `(#9, ldr_2)`。观察红箭头标注的每次迭代终点 `bne` 提交时刻：**C8 $\to$ C11 $\to$ C14**，相邻间隔恰好 **3 周期/迭代**，完美追平了 Slide 78 无限资源理想数据流机的理论速度！

![Slide 100：超标量乱序执行多项式求值两轮迭代（红/橙）的流水线与真数据依赖（RAW）映射图——2-wide 顺序前端取指译码后，3 条执行通道严格按右侧红/橙 RAW 依赖边动态乱序执行](/assets/images/02_ilp_s100.png)

![Slide 103：超标量乱序执行多项式求值的稳态全貌——前端与提交严格按程序顺序（从左到右），中间乱序执行，第 6 周期 Commit 空拍等待 mla 完成后通过 2-wide 退休追平节奏，稳态达到每 3 周期完成 1 次迭代（IPC = 5/3）](/assets/images/02_ilp_s103.png)

---

## 四、现代 OoO 性能双界心智模型、软件破局与 ILP 扩展墙

### 4.1 性能双界模型：延迟下界 vs. 吞吐下界

Slide 107 揭示了乱序执行带给软件工程师的最大红利：**性能可移植性**大幅增强，且紧凑循环的稳态性能分析反而变得异常简洁！在缓存命中、分支可预测的前提下，现代超标量乱序核上每轮迭代耗时 $T_{\text{iter}}$ 可以高精度地由两个理论下界的最大值刻画：

<div class="formula-card" markdown="1">
<div class="box-label">现代 OoO 处理器双界性能模型</div>

$$T_{\text{iter}} \ge \max\!\Big(\underbrace{T_{\text{latency}}}_{\text{延迟下界}},\;\; \underbrace{T_{\text{throughput}}}_{\text{吞吐下界}}\Big)$$

- **延迟下界**（Latency Bound，Slide 80）：遍历数据流图中所有跨迭代真数据依赖环（Loop-Carried RAW Cycle）$C$，设环上指令总延迟为 $\sum_{op \in C} L(op)$，跨越迭代距离为 $D(C)$，则：
  $$T_{\text{latency}} = \max_{C \in \text{RAW Cycles}} \frac{\sum_{op \in C} L(op)}{D(C)}$$
- **吞吐下界**（Throughput Bound，Slide 106）：遍历处理器每类专用执行端口 $u$，设每轮迭代消耗该类端口的操作数为 $N_u$、端口有效发射率为 $R_u$（条/周期；若端口非流水化且单次占槽 $C_u$ 周期，则总占用为 $\sum C_u$），则：
  $$T_{\text{throughput}} = \max_{u \in \text{Ports}} \frac{N_u}{R_u}$$
</div>

用本讲的两个真实配置（Slide 103 vs. Slide 105）做一次立竿见影的对比：

- **配置 A（Slide 103：3 个通用执行端口，无结构冒险）**：
  - 延迟下界：3 条跨迭代环分别为 `ldr`（$2/1 = 2$）、`mul`（$2/1 = 2$）、`mla`（$3/1 = 3$）$\implies T_{\text{latency}} = 3\text{ cyc/iter}$；
  - 吞吐下界：每轮 5 条指令总占槽 $2 + 1 + 3 + 2 + 1 = 9$ 端口·周期，3 端口均摊 $T_{\text{throughput}} = 9 / 3 = 3\text{ cyc/iter}$；
  - 结果：$\max(3, 3) = \mathbf{3\text{ 周期/迭代}}$。
- **配置 B（Slide 105：专用化端口——1 Mem + 1 Int + 1 非流水化 Mult）**：
  真实 CPU 的执行单元按功能特化（浮点、整数、访存、乘法各自独立）。当操作数已就绪却因对应端口被占而无法发射时，即爆发**结构冒险**（Structural Hazard，Slide 104）：
  - Mem 端口：$1 \times \text{ldr}(2) = 2\text{ cyc/iter}$；
  - Int 端口：$1 \times \text{cmp}(1) + 1 \times \text{bne}(1) = 2\text{ cyc/iter}$；
  - Mult 端口（非流水化）：$1 \times \text{mla}(3) + 1 \times \text{mul}(2) = \mathbf{5\text{ cyc/iter}}$！
  - 结果：$T_{\text{iter}} \ge \max(3, 5) = \mathbf{5\text{ 周期/迭代}}$，程序从 Latency-Bound 骤然退化为 **Throughput-Bound**，性能直降 $40\%$！

### 4.2 工程调优常见误区（Pitfalls）与破局矩阵

许多工程师优化循环时盲目依赖“感觉”，反而越改越慢。对照双界模型，四类高频误区一清二楚：

| 常见工程误区（Pitfall） | 为什么失效？ | 正确的第一性原理破局策略 |
| :--- | :--- | :--- |
| **在 Latency-Bound 循环里靠编译器重排指令** | 乱序硬件自己就能跨迭代重排非关键路径；单条跨迭代 RAW 环长（如 `mla` 3 周期）纹丝未动 | 使用**循环展开 + 多路独立累加器**（Multiple Accumulators），把一条串行环拆成 $k$ 条独立链，将延迟下界降至 $L/k$ |
| **在 Throughput-Bound 循环里狂加多路累加器** | 多路累加器不减少瓶颈端口的总操作数（例如 Slide 105 的每轮 `mla + mul` 总数未变），还可能耗尽寄存器导致栈溢出（Spill） | **减少瓶颈端口指令数**：改用更省运算的算法（如 Horner 法则砍掉 `mul`）、强度削减，或升级为 **SIMD 向量指令**（见 [Lecture 03](../03_basicarch/)） |
| **迷信 OoO 能掩盖一切控制流开销** | 乱序引擎只能执行前端取进来的指令；随机数据分支导致频繁 Flush，前端饥饿（Fetch-Bound） | 用 `cmov` / 位运算改写为**无分支代码**，或在批量处理前对数据按键值排序/分桶 |
| **以为 1-wide OoO 或超大缓存就能解决一切** | 1-wide OoO 仍受限于 $\text{IPC} \le 1$；宽超标量若遇到长延迟 Cache Miss 填满 ROB，窗口一样会停转（ROB Full Stall） | 兼顾内存局部性与软硬件预取（详见 [Lecture 08](../08_progperf2/)），用 Roofline 统筹计算与访存边界 |

### 4.3 ILP 扩展墙：为什么宽发射乱序核（$W > 6\text{--}8$）必然走向多核？

既然 2-wide / 4-wide 超标量 OoO 如此神奇，为什么芯片架构师不直接造一颗 16-wide 或 32-wide 的超级单核，让所有串行程序躺赢？Slides 108–112 给出了硬核的电路复杂度账单。

设超标量发射宽度为 $W$，流水深度为 $D$。要喂饱宽而深的流水线（例如 Slide 111 举的例子：4-wide $\times$ 20 级 = 80 条在途指令；现代高性能 OoO 核心更是动辄缓冲数百条在途微操作），指令窗口容量 $N_{\text{win}}$（发射队列 IQ / ROB）至少要随 $W \cdot D$ 同步扩张。审视核心内部五个核心硬件模块随 $W$ 的面积、连线与功耗增长率：

| 微架构核心模块 | 硬件电路工作本质 | 复杂度阶数 | 物理与时序瓶颈 |
| :--- | :--- | :---: | :--- |
| **同拍依赖检查与重命名**（Rename Logic） | 对同周期进入的 $W$ 条指令的源/目的寄存器两两比对，处理组内 RAW 覆盖并并发更新 RAT | **$O(W^2)$** | 需要约 $2\binom{W}{2}$ 组比较器，且 RAT 多端口 SRAM 单元面积随端口数平方 $\propto W^2$ 暴涨 |
| **发射队列唤醒逻辑**（Wakeup CAM） | 每拍向 $N_{\text{IQ}}$ 个等待条目广播 $W$ 个完成物理寄存器标签，每条目比对 2 个源标签 | **$O(N_{\text{IQ}} \cdot W) \sim O(W^2\text{--}W^3)$** | 内容寻址存储器（CAM）每拍全阵列放电比对，是 OoO 核心头号功耗热点与温度峰值区 |
| **物理寄存器堆**（PRF） | 每拍支撑 $2W$ 个并发读端口与 $W$ 个并发写端口 | **$O(N_{\text{PRF}} \cdot W^2)$** | 多端口 SRAM 字线/位线面积按总端口数平方 $(3W)^2 = 9W^2$ 膨胀，单次读取很快突破单周期时序 |
| **旁路前递交叉开关**（Bypass Network） | 将 $W$ 个执行单元输出全互连送回 $2W$ 个执行单元输入端 | **$O(W^2)$** | 需要 $2W$ 个 64-bit 宽 $W$-to-1 多路复用器与长跨距金属布线，RC 线延迟直接压低主频上限 |
| **访存歧义消解队列**（LSQ） | 每条 Load 与所有更老在途 Store 进行全相联地址比对并按字节掩码前递 | **$O(N_{\text{SQ}} \cdot W_{\text{mem}})$** | 全相联地址比较阵列能耗极高，死死限制单核每周期并发 Load/Store 数量 |

更致命的是，**硬件代价按平方乃至立方爆炸，程序侧的可挖掘 ILP 却迅速枯竭**：
- 通用整数程序的平均基本块（Basic Block）仅 4–7 条指令。想在单拍凑齐 16 条独立指令，前端必须一口气连续跨过 3–4 个条件分支进行投机。即使单次分支预测准确率高达 $95\%$，连续 4 个分支全部猜对的概率也跌落至 $0.95^4 \approx \mathbf{81.5\%}$——窗口里近两成的庞大投机计算与电能全部白烧！
- Slide 111 给出经验定论：**即便假设拥有完美硬件调度器，超过 6–8 宽度的超标量发射对绝大多数串行程序几乎不再带来实质加速**。

这正是推动计算机体系结构进入并行时代的分水岭（Slide 112）：正如 [Lecture 01](../01_whyparallelism/) 推导的 **Pollack 法则**（$\text{Perf} \propto \sqrt{\text{Area}}$），花 $4\times$ 面积把单核拉宽，性能或许只涨 $1.4\times$ 甚至更少；而把同样面积复制为 4 颗精简独立核心（或数百个轻量 SIMD/GPU 通道），硬件面积效率与每瓦特峰值吞吐直接成倍跃升。产业界曾因为“并行软件太难写”而竭力推迟多核的到来，但物理与复杂度双重铁壁终究不可逾越——这也是下一讲 [Lecture 03：现代多核、SIMD 与硬件多线程](../03_basicarch/) 以及 [Lecture 05：GPU 架构与 CUDA 编程](../05_cuda_programming/) 登场的根本原因。

---

## 五、实践演练导引与工程自测思考题

在翻开答案之前，建议拿出纸笔，沿着“**画 RAW 数据流环 $\to$ 算 $T_{\text{latency}}$ 与 $T_{\text{throughput}}$ $\to$ 检查分支与重命名约束**”的三步工作流亲手推演以下四道核心工程题。

<details class="problem-details">
<summary>思考题 1：超深流水线的高主频红利何时被分支误预测反噬？（定量推导）</summary>
<div class="details-body" markdown="1">

**题目**：比较两款同为 **4-wide 超标量**（$\text{CPI}_{\text{ideal}} = 0.25$）的乱序 CPU：
- **处理器 A**：14 级流水线（误预测惩罚 $D_A = 14$ 周期），主频 $f_A = 3.0\text{ GHz}$；
- **处理器 B**：28 级超深流水线（误预测惩罚 $D_B = 28$ 周期），凭借更浅的级间组合逻辑将主频拉高至 $f_B = 4.2\text{ GHz}$。

某程序分支指令占比 $f_{\text{br}} = 0.20$，忽略缓存缺失，仅计入分支冲刷惩罚 $\text{CPI} = \text{CPI}_{\text{ideal}} + f_{\text{br}} \cdot p_{\text{miss}} \cdot D_{\text{pipe}}$。

1. 分支预测准确率为 $98\%$（$p_{\text{miss}} = 0.02$）时，分别计算 A 与 B 的有效 IPC 与指令吞吐率（$\text{GIPS} = \text{IPC} \times f$），谁更快？
2. 当负载切换为随机数据条件判断，准确率跌至 $85\%$（$p_{\text{miss}} = 0.15$）时，重新计算二者的 GIPS。
3. 求出处理器 B 反被处理器 A 反超的临界误预测率 $p_{\text{miss}}^*$。

---

**完整解答**：

1. **当 $p_{\text{miss}} = 0.02$（98% 准确率）时**：
   - 处理器 A：
     $$\text{CPI}_A = 0.25 + 0.20 \times 0.02 \times 14 = 0.306 \implies \text{IPC}_A \approx 3.268, \quad \text{GIPS}_A = 3.268 \times 3.0 \approx \mathbf{9.80\text{ GIPS}}$$
   - 处理器 B：
     $$\text{CPI}_B = 0.25 + 0.20 \times 0.02 \times 28 = 0.362 \implies \text{IPC}_B \approx 2.762, \quad \text{GIPS}_B = 2.762 \times 4.2 \approx \mathbf{11.60\text{ GIPS}}$$
   - 在高可预测分支下，B 凭借 $40\%$ 主频优势实际领先 A 约 **$18.4\%$**。

2. **当 $p_{\text{miss}} = 0.15$（85% 准确率）时**：
   - 处理器 A：
     $$\text{CPI}_A = 0.25 + 0.20 \times 0.15 \times 14 = 0.67 \implies \text{IPC}_A \approx 1.493, \quad \text{GIPS}_A = 1.493 \times 3.0 \approx \mathbf{4.48\text{ GIPS}}$$
   - 处理器 B：
     $$\text{CPI}_B = 0.25 + 0.20 \times 0.15 \times 28 = 1.09 \implies \text{IPC}_B \approx 0.917, \quad \text{GIPS}_B = 0.917 \times 4.2 \approx \mathbf{3.85\text{ GIPS}}$$
   - 尽管 B 主频高出 $40\%$，实际吞吐却反被 A 甩开 **$16.4\%$**！翻倍的冲刷惩罚彻底吞噬了高主频红利。

3. **临界误预测率 $p_{\text{miss}}^*$**：令 $\text{GIPS}_A = \text{GIPS}_B$，即 $\frac{f_A}{\text{CPI}_A} = \frac{f_B}{\text{CPI}_B}$：
   $$\frac{3.0}{0.25 + 2.8 p} = \frac{4.2}{0.25 + 5.6 p} \implies 0.75 + 16.8 p = 1.05 + 11.76 p \implies 5.04 p = 0.30 \implies p_{\text{miss}}^* \approx \mathbf{5.95\%}$$
   只要分支预测准确率低于 $94.05\%$，28 级高主频流水线就会全面败北——这正是 Intel 放弃 31 级 NetBurst（Pentium 4）回归 14 级 Core 微架构的定量数学注脚。

</div>
</details>

<details class="problem-details">
<summary>思考题 2：寄存器重命名、WAR/WAW 消除与 ROB 精确异常恢复演练</summary>
<div class="details-body" markdown="1">

**题目**：给定如下指令序列（初始 RAT 映射 `r1->p1, r2->p2, r3->p3, r4->p4`，空闲物理寄存器列表依次为 `p5, p6, p7, p8, p9`）：

```arm
I1: div  r1, r2, r3     ; 延迟 12 周期，假设 r3 == 0 会在执行完毕时触发除零异常
I2: add  r4, r1, r2     ; 延迟 1 周期
I3: mul  r2, r3, r4     ; 延迟 3 周期
I4: sub  r1, r3, r4     ; 延迟 1 周期
I5: add  r3, r3, #1     ; 延迟 1 周期（无任何 RAW 依赖 I1–I4）
```

1. 列出 `I1`–`I5` 之间全部的 RAW、WAR 与 WAW 依赖关系。
2. 写出经过 Rename 阶段后的物理寄存器版本指令流、每步 RAT 更新以及 ROB 中记录的**待释放旧物理寄存器**。
3. 在 OoO 核上，`I5` 在第 2 周期就已算完写回，而 `I1` 直到第 13 周期才检测出除零异常。ROB 与双 RAT（Frontend RAT + Arch RAT）如何确保操作系统接管时呈现**精确异常**（即 `r3` 仍是旧值，`I2`–`I5` 仿佛从未发生）？

---

**完整解答**：

1. **三类数据依赖全集**：
   - **RAW（真依赖）**：`I1 -> I2`（经 `r1`）；`I2 -> I3`（经 `r4`）；`I2 -> I4`（经 `r4`）。
   - **WAR（反依赖）**：`I1 -> I3` 与 `I2 -> I3`（读 `r2` 先于写 `r2`）；`I1/I3/I4 -> I5`（读 `r3` 先于写 `r3`）。
   - **WAW（输出依赖）**：`I1 -> I4`（先后写 `r1`）。

2. **重命名映射与 ROB 旧物理寄存器追踪**：

   | ROB# | 原指令 | 重命名后微操作 | 新分配 preg | Frontend RAT 更新 | ROB 记录的 old preg（提交时回收） |
   | :---: | :--- | :--- | :---: | :---: | :---: |
   | #0 | `I1: div r1, r2, r3` | `div p5, p2, p3` | `p5` | `r1 -> p5` | `p1` |
   | #1 | `I2: add r4, r1, r2` | `add p6, p5, p2` | `p6` | `r4 -> p6` | `p4` |
   | #2 | `I3: mul r2, r3, r4` | `mul p7, p3, p6` | `p7` | `r2 -> p7` | `p2` |
   | #3 | `I4: sub r1, r3, r4` | `sub p8, p3, p6` | `p8` | `r1 -> p8` | `p5` |
   | #4 | `I5: add r3, r3, #1` | `add p9, p3, #1` | `p9` | `r3 -> p9` | `p3` |

   可见 `I5` 写入全新物理寄存器 `p9`，既不破坏 `I1/I3/I4` 读取旧 `p3`（WAR 消除），又无需等待 `I1`，故可在第 2 周期直接乱序执行完毕；`I4` 写 `p8` 与 `I1` 写 `p5` 互不覆写（WAW 消除）。

3. **精确异常的硬件恢复时序**：
   - 第 2 周期末，`I5` 将结果写入 `p9` 并在 `ROB#4` 置位 `Completed = 1`。但此时 `ROB#0`（`I1`）仍卡在 ROB 头部未完成，故 `I5` **严禁提交**——架构级 `Arch RAT` 依旧维持初始映射 `{r1->p1, r2->p2, r3->p3, r4->p4}`，旧物理寄存器 `p3` 完好无损。
   - 第 13 周期末，`I1` 完成除法发现除零，在 `ROB#0` 置位 `Exception = DIV_ZERO`。
   - 第 14 周期，`ROB#0` 位于队列头部且携带异常标记，提交级触发**精确异常冲刷**：① 作废 `ROB#0` 及全部年轻条目 `#1–#4`，把投机分配的 `p5–p9` 全部归还 Free List；② 用干净的 `Arch RAT` 瞬间覆写 `Frontend RAT`；③ 将 PC 重定向至操作系统除零异常处理程序。操作系统读到的 `r1–r4` 严格停留在 `I1` 之前的状态（`p1–p4`）。

</div>
</details>

<details class="problem-details">
<summary>思考题 3：多项式求值循环的双界诊断与软件破局（2 路展开 + Horner 法则）</summary>
<div class="details-body" markdown="1">

**题目**：回到本讲贯穿循环 `poly()`，设目标现代超标量 OoO 处理器的执行端口配置如下：
- **1 个全流水化 Load 端口**：`ldr` 延迟 2 周期，吞吐 **1 条/周期**；
- **2 个整数 ALU 端口**：`cmp`、`bne`、`add` 延迟 1 周期，总吞吐 **2 条/周期**；
- **1 个全流水化乘/乘加端口（Pipelined Mult/MLA）**：`mul` 延迟 2 周期、`mla` 延迟 3 周期，但端口内部已全流水化，每周期可新发射 **1 条**乘法类指令（即 `mul` 或 `mla` 吞吐合计 1 条/周期）。

请用**每元素周期数**（Cycles Per Element, CPE）作为统一指标回答：

1. 计算原始 `poly()` 循环的 $T_{\text{latency}}$、$T_{\text{throughput}}$ 与稳态 CPE，判断它属于 Latency-Bound 还是 Throughput-Bound。
2. 改用 **2 路循环展开 + 双独立累加器**（`val0, val1` 与步长 `x2 = x * x`）：
   ```c
   int x2 = x * x;
   int p0 = 1, p1 = x;
   int val0 = 0, val1 = 0;
   for (int j = 0; j < terms; j += 2) {
       val0 += coef[j]     * p0;
       val1 += coef[j + 1] * p1;
       p0 *= x2;
       p1 *= x2;
   }
   return val0 + val1;
   ```
   重新计算新的 CPE，并指出性能瓶颈发生了什么转移。
3. 改用 **Horner 法则**（从高次项向低次项迭代：`value = value * x + coef[j]`，每元素仅需 1 条 `ldr` + 1 条 `mla`，彻底砍掉 `mul`！）。对比**单路 Horner** 与 **3 路拆分 Horner**（对 $j \equiv 0, 1, 2 \pmod 3$ 以步长 $x^3$ 并行三条链，最后合并 `v0 + v1*x + v2*x^2`）的 CPE！

---

**完整解答**：

1. **原始 `poly()`（每迭代 1 元素）**：
   - 延迟下界：跨迭代 RAW 环分别为 `ldr`（2）、`mul`（2）、`mla`（3）$\implies T_{\text{latency}} = \mathbf{3.0\text{ CPE}}$。
   - 吞吐下界：Load 端口 $1/1 = 1.0$；Int 端口 $2/2 = 1.0$；Mult 端口每元素需 1 `mla` + 1 `mul` = 2 条乘法类指令 $\implies 2/1 = \mathbf{2.0\text{ CPE}}$。
   - 预计性能：$\text{CPE} = \max(3.0, 2.0) = \mathbf{3.0\text{ CPE}}$，属于 **Latency-Bound**（全流水化乘法端口浪费了 $33\%$ 吞吐）。

2. **2 路展开 + 双独立累加器（每迭代 2 元素）**：
   - 延迟下界：`val0` 与 `val1` 构成两条互不依赖的 `mla` 链，各自每处理 2 元素耗时 3 周期 $\implies T_{\text{latency}} = 3 / 2 = \mathbf{1.5\text{ CPE}}$；双 `mul` 链 $2 / 2 = 1.0\text{ CPE}$。
   - 吞吐下界：Load 端口 $2\text{ ldr} / 2\text{ elem} = 1.0\text{ CPE}$；Mult 端口每迭代 2 `mla` + 2 `mul` = 4 条指令 $\implies 4 / 2 = \mathbf{2.0\text{ CPE}}$！
   - 预计性能：$\text{CPE} = \max(1.5, 2.0) = \mathbf{2.0\text{ CPE}}$（提速 **$1.5\times$**）。瓶颈已成功从 Latency-Bound 转移为 **Multiplication Port Throughput-Bound**——此时即使继续展开到 4 路或 8 路，CPE 也不会再低于 $2.0$！

3. **Horner 法则双界对比**：
   - **单路 Horner**：彻底消除了 `mul`，Mult 端口吞吐下界从 $2.0$ 骤降至 $1/1 = 1.0\text{ CPE}$；但单条 `mla` 依赖链仍有 $T_{\text{latency}} = 3.0\text{ CPE}$，因此单路 Horner 反而卡在 $\max(3.0, 1.0) = \mathbf{3.0\text{ CPE}}$（比 2 路展开还慢！这是典型的“降了吞吐下界却没破延迟环”陷阱）。
   - **3 路拆分 Horner（每迭代 3 元素）**：
     - 延迟下界：3 条独立 `mla` 链 $\implies 3 / 3 = \mathbf{1.0\text{ CPE}}$；
     - Load 吞吐下界：$3 / 3 = \mathbf{1.0\text{ CPE}}$；
     - Mult 吞吐下界：3 条 `mla` $\implies 3 / 3 = \mathbf{1.0\text{ CPE}}$；
     - 最终实现 $\mathbf{1.0\text{ CPE}}$——较原始代码提速整整 **$3\times$**，同时打满延迟下界与全部关键执行端口的吞吐上限！

</div>
</details>

<details class="problem-details">
<summary>思考题 4：架构师定量权衡——为什么拉宽到 16-wide 乱序单核必败给 4 核并行？</summary>
<div class="details-body" markdown="1">

**题目**：假设一块芯片拥有固定硅片面积 $A$，基准核心是一颗面积为 $A/4$ 的 **4-wide 乱序核心**（单核性能记为 $1.0$）。现考虑两种芯片架构方案：
- **方案 I（巨型单核）**：把全部面积 $A$ 投入打造一颗极宽乱序单核。依据 Pollack 经验法则（$\text{Perf} \propto \sqrt{\text{Area}}$），单核性能最多提升至基准核的 $\sqrt{4} = 2.0\times$；此外，若该核心试图凑齐 16 条独立指令，平均需连续跨越 $k = 3$ 个条件分支（单次分支预测准确率 $95\%$）。
- **方案 II（四核对称多核）**：直接复制 4 颗面积为 $A/4$ 的基准 4-wide 乱序核。

1. 在方案 I 中，连续跨过 3 个条件分支全部预测命中的概率是多少？说明这对超大乱序窗口能效的直接打击。
2. 设待运行程序中有比例 $p$ 的工作可完美并行化（Amdahl 定律），$(1-p)$ 为严格串行部分。分别写出方案 I 与方案 II 相对于单颗基准核的加速比 $S_{\text{I}}$ 与 $S_{\text{II}}(p)$，并求出方案 II 反超方案 I 所需的最小并行度阈值 $p^*$。
3. 结合本讲的 $O(W^2)$ 复杂度墙，解释为什么现实中即便串行代码仍占一定比例，业界最终也没有选择方案 I，而是走向了多核甚至大小核异构（见 [Lecture 20B](../20_heterogeneity/)）？

---

**完整解答**：

1. **跨多分支投机命中率**：
   $$P(\text{3 分支全中}) = 0.95^3 \approx \mathbf{85.7\%}$$
   这意味着每 7 次大窗口投机里就有约 1 次全盘作废。更糟的是，宽度 $W$ 翻倍会使 Rename、Wakeup CAM、PRF 与 Bypass 网络的动态能耗按 $O(W^2)$ 增长，大窗口中大量投机指令在被冲刷前已经消耗了惊人的动态电量，导致**每瓦特有效性能**急剧恶化。

2. **Amdahl 定律加速比临界点**：
   - 方案 I（纯单核加速 $2\times$）：无论并行度 $p$ 为何值，均获得 $S_{\text{I}} = 2.0$。
   - 方案 II（4 颗基准核）：由 Amdahl 定律，
     $$S_{\text{II}}(p) = \frac{1}{(1 - p) + \dfrac{p}{4}}$$
   - 令 $S_{\text{II}}(p) > S_{\text{I}} = 2.0$：
     $$(1 - p) + \frac{p}{4} < \frac{1}{2} \implies 1 - \frac{3}{4} p < \frac{1}{2} \implies p > \frac{2}{3} \approx \mathbf{66.7\%}$$
   - 只要程序的可并行比例超过 $66.7\%$，4 核方案即可在同等硅面积下击败理想 Pollack 巨核；而在 $p \to 1$ 的数据并行场景（图像、科学计算、深度学习）中，4 核性能更是巨核的 $2\times$（且功耗显著更低）。

3. **现实工程定论**：
   实际上，超过 6–8 宽度的超标量核连 Pollack 法则的 $\sqrt{\text{Area}}$ 曲线都难以维持——$O(W^2)$ 的旁路布线与多端口寄存器堆延迟反而会拉低主频，热密度也直接撞上散热上限。因此现代芯片的最佳解是**保留适度宽度的乱序核**（4–8 wide，用可承受的硬件代价守住串行延迟底线），再将剩余晶体管全面投入**多核、宽 SIMD 向量单元与专用众核加速器**，由并行算法与系统软件释放吞吐红利。

</div>
</details>
