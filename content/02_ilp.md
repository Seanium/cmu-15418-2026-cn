本讲系统剖析现代通用处理器（CPU）如何在对外严格维持“指令按程序顺序、一次执行一条”这一语义假象的前提下，依靠硬件动态挖掘**指令级并行**（Instruction-Level Parallelism, ILP）来加速单线程串行程序。课程从 CPU、GPU、FPGA 等处理器形态的本质分化切入，以 ARM 平台上的多项式求值循环为贯穿案例，依次递进地展开顺序执行模型、指令流水线、数据冒险与停顿/前递机制、控制冒险与分支投机、数据流图与延迟下界、乱序执行微架构、超标量乱序调度、结构冒险与吞吐量下界，最终剖析超标量调度的 $O(W^2)$ 复杂度与 ILP 扩展极限，阐明产业界转向多核体系结构的深层必然性。

---

## 一、课程导论与处理器架构分化（Slides 001–014）

### Slide 001 · 课程标题：指令级并行

![Slide 001：第 2 讲 指令级并行](/assets/slides/02_ilp/slide-001.jpg)

**第 2 讲：指令级并行（Instruction-Level Parallelism）**

- 课程名称：15-418 并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- 学期与课程编号：CMU 15-418 / 15-618，2026 年秋季学期（Fall 2026）

---

### Slide 002 · 多种多样的处理器形态

![Slide 002：CPU、GPU、FPGA 与其他专用处理器形态概览](/assets/slides/02_ilp/slide-002.jpg)

**多种多样的处理器（Many kinds of processors）**

- 画面自左向右依次展示了四类典型硬件形态的实物照片：
  - **CPU**：Intel Core i7 通用中央处理器芯片；
  - **GPU**：面向大规模并行计算的图形处理器加速卡；
  - **FPGA**：Intel Stratix 10 现场可编程门阵列芯片；
  - **Etc.（其他）**：高速可编程网络交换机及专用加速硬件机箱。
- 核心设问（红字强调）：**为什么存在如此多种处理器？究竟是什么将它们区分开来？**

---

### Slide 003 · 为何存在如此多种处理器？

![Slide 003：不同处理器面向不同类型程序，本讲聚焦 CPU](/assets/slides/02_ilp/slide-003.jpg)

**为何存在如此多种处理器？（Why so many kinds of processors?）**

**每种处理器都是为不同类型的程序而设计的：**

- **CPU**（图中以红色椭圆圈出并标注 **TODAY**，表明本讲聚焦于此）：
  - 面向“**串行**”（Sequential）代码——即单线程或少量线程的程序。
- **GPU**：
  - 面向包含大量彼此独立工作的程序 $\rightarrow$ “**天然并行**”（Embarrassingly parallel）负载。
- **其他各类专用处理器**：面向深度神经网络（Deep neural networks）、数字信号处理（Digital signal processing）等领域。

---

### Slide 004 · 上讲回顾：ILP 与流水线为何触顶？

![Slide 004：Intel CPU 历史发展趋势图——主频与 ILP 收益趋于平缓](/assets/slides/02_ilp/slide-004.jpg)

**回顾上一讲内容：ILP 与流水线已趋于枯竭……原因何在？**

- 图表展示 1970 年至 2010 年间 **Intel CPU 演进趋势**（数据来源：Intel、Wikipedia、K. Olukotun），纵轴采用对数坐标，涵盖从 386、Pentium、Pentium 4 到 Dual-Core Itanium 2 的代表性处理器：
  - **绿色方块曲线（晶体管密度，Transistor density）**：遵循摩尔定律持续呈指数级增长；
  - **深蓝圆点曲线（时钟频率，Clock frequency）**：自 2005 年前后起停止增长（右侧红框标注：**处理器时钟频率停止上升**）；
  - **浅蓝三角曲线（功耗，Power）**：随主频趋于功耗墙上限而平缓；
  - **紫红圆点曲线（指令级并行，ILP）**：在 2000 年之后同样完全拉平（右侧红框标注：**从 ILP 中已无法获得进一步性能收益**）。

---

### Slide 005 · 并行贯穿整个计算机体系结构

![Slide 005：程序加速的核心范式与两大根本问题](/assets/slides/02_ilp/slide-005.jpg)

**并行贯穿体系结构（Parallelism pervades architecture）**

- 加速程序的本质归根结底在于**并行**：
  1. 找出彼此独立的工作（Find independent work）；
  2. 并行执行这些工作（Execute it in parallel）；
  3. 收获性能红利（Profit）。
- 两个核心架构问题：
  - **并行性存在于何处？**（Where is the parallelism?）
  - **应当由谁来负责寻找并行性？**（Whose job is it to find parallelism?）

---

### Slide 006 · 并行性存在于何处？

![Slide 006：CPU 与 GPU 对并行粒度的根本差异](/assets/slides/02_ilp/slide-006.jpg)

**并行性存在于何处？（Where is the parallelism?）**

**不同处理器采取了截然不同的路线：**

- **CPU：指令级并行（Instruction-level parallelism）**
  - **隐式**（Implicit）；
  - **细粒度**（Fine-grain）。
- **GPU：线程级与数据级并行（Thread- & data-level parallelism）**
  - **显式**（Explicit）；
  - **粗粒度**（Coarse-grain）。

---

### Slide 007 · 应当由谁来寻找并行性？

![Slide 007：硬件动态调度 vs. 软件显式暴露并行](/assets/slides/02_ilp/slide-007.jpg)

**应当由谁来寻找并行性？（Whose job to find parallelism?）**

**不同处理器采取了截然不同的路线：**

- **CPU：由硬件动态调度指令**
  - 硬件昂贵且极其复杂 $\rightarrow$ 核心数量少（数十个核心）；
  - 编写高性能软件（相对而言）较为容易。
- **GPU：由软件显式表达并行性**
  - 硬件简洁且成本低廉 $\rightarrow$ 核心数量庞大（数千个核心）；
  - 编写高性能软件（通常）较为困难。

---

### Slide 008 · 架构差异可视化：Pentium 4 芯片版图

![Slide 008：Intel Pentium 4 Northwood（2002）完整芯片版图](/assets/slides/02_ilp/slide-008.jpg)

**可视化这些差异（Visualizing these differences）**

- **Intel Pentium 4 "Northwood"**（2002 年）处理器芯片裸片版图（Die Photo）。
- 图中可见底部的两块 256 KB 二级缓存（L2 Cache Block）与标签/传输缓冲区、右上角的 12k 微操作跟踪缓存（80 KB, 8 路组相联），以及中上部的浮点/MMX/SSE2 运算与寄存器区域和周边大面积的控制与调度电路。

---

### Slide 009 · 架构差异可视化：Pentium 4 的执行单元占比

![Slide 009：Pentium 4 版图中实际执行指令的运算单元高亮对比](/assets/slides/02_ilp/slide-009.jpg)

**可视化这些差异（Visualizing these differences）**

- **Intel Pentium 4 "Northwood"（2002 年）**
- **高亮区域才是真正执行指令的部分**（图中仅高亮了中上方的 MMX ALU/移位器、浮点加法器、浮点与整数乘法器，以及正中央一小块标号 5–8 的整数 ALU 阵列）。
- $\rightarrow$ **芯片绝大部分面积都花在了指令调度上（而非真正执行程序运算）**。

---

### Slide 010 · 架构差异可视化：NVIDIA H100 芯片版图

![Slide 010：NVIDIA H100（2022）完整芯片版图](/assets/slides/02_ilp/slide-010.jpg)

**可视化这些差异（Visualizing these differences）**

- **NVIDIA H100（2022 年）** GPU 芯片版图示意。
- 版图中可见大面积呈网格状规则排布的绿色流多处理器阵列（Streaming Multiprocessor, SM，标注有 `16x SM`、`4x SM`、`3x SM` 等区块）、居中两条蓝紫色 24 MiB L2 缓存分区，以及芯片上下与左右边缘的 HBM 物理层、512 位存储控制器、NVLink 物理层与 PCIe 控制器。

---

### Slide 011 · 架构差异可视化：NVIDIA H100 的执行单元占比

![Slide 011：NVIDIA H100 版图中实际执行指令的 SM 阵列高亮对比](/assets/slides/02_ilp/slide-011.jpg)

**可视化这些差异（Visualizing these differences）**

- **NVIDIA H100（2022 年）**
- **高亮区域是实际执行指令的部分**（图中大片绿色 SM 阵列全部保持高亮，而中央 L2 缓存与边缘 I/O 区域被压暗）。
- $\rightarrow$ **芯片绝大部分面积都用于执行程序本身**。
  - （其余部分也主要是 I/O 接口与存储子系统，而非复杂的指令调度器。）

---

### Slide 012 · 本讲学习目标

![Slide 012：CPU 利用 ILP 加速串行代码的三大核心机制](/assets/slides/02_ilp/slide-012.jpg)

**今天你将学到……（Today you will learn…）**

**CPU 如何利用 ILP 来加速串行代码：**

- **核心思想**：
  - **流水线与超标量**（Pipelining & Superscalar）：在同一时刻同时处理多条指令；
  - **乱序执行**（Out-of-order execution）：每当指令“就绪”（ready）时，即刻动态调度执行；
  - **投机执行**（Speculation）：猜测程序接下来会做什么以发掘更多独立工作，并在猜错时“回滚”（rolling back）。
- **最高约束**：CPU 必须在完成上述全部优化的同时，**对外维持“指令按程序顺序、一次执行一条”的假象**。

---

### Slide 013 · 换言之……本讲的主角

![Slide 013：Pentium 4 版图反向高亮——聚焦前端解码与乱序调度控制逻辑](/assets/slides/02_ilp/slide-013.jpg)

**换言之……今天的主题正是这些部分（In other words… Today is about:）**

- 图中将 Pentium 4 "Northwood" 版图中底部的 L2 缓存与中部的执行单元（ALU/乘法器/加法器）全部压暗，**反向高亮了占据芯片主体的庞大非执行区域**——即取指、译码、微操作缓存、分支预测、寄存器重命名、动态调度与乱序控制逻辑。本讲正是要揭开这大片“调度硅片”背后的工作原理。

---

### Slide 014 · 准备启程

![Slide 014：系好安全带，欢迎随时提问](/assets/slides/02_ilp/slide-014.jpg)

**系好安全带！（Buckle up!）**

- **……但请随时提问！**（…But please ask questions!）

---

## 二、贯穿案例：多项式求值与简单顺序 CPU 模型（Slides 015–036）

### Slide 015 · 案例引入：多项式求值 C 代码

![Slide 015：多项式求值函数 poly 的 C 语言实现](/assets/slides/02_ilp/slide-015.jpg)

**案例：多项式求值（Example: Polynomial evaluation）**

```c
int poly(int *coef,
         int terms, int x) {
  int power = 1;
  int value = 0;
  for (int j = 0; j < terms; j++) {
    value += coef[j] * power;
    power *= x;
  }
  return value;
}
```

该函数计算多项式 $\sum_{j=0}^{\text{terms}-1} \text{coef}[j] \cdot x^j$ 的值，每次迭代将当前系数与幂次 `power` 相乘并累加至 `value`，再将 `power` 乘以 `x`。

---

### Slide 016 · 在 ARM 平台上编译多项式求值函数

![Slide 016：poly 函数对应的 ARM 汇编代码与寄存器映射](/assets/slides/02_ilp/slide-016.jpg)

**案例：多项式求值（Example: Polynomial evaluation）**

- **在 ARM 平台上编译（Compiling on ARM）**

左侧为 C 源码，右侧为编译生成的 ARM 汇编代码：

```arm
poly:
  cmp     r1, #0
  ble     .L4
  push    {r4, r5}
  mov     r3, r0
  add     r1, r0, r1, lsl #2
  movs    r4, #1
  movs    r0, #0
.L3:
  ldr     r5, [r3], #4
  cmp     r1, r3
  mla     r0, r4, r5, r0
  mul     r4, r2, r4
  bne     .L3
  pop     {r4, r5}
  bx      lr
.L4:
  movs    r0, #0
  bx      lr
```

寄存器用途映射（图中右上角红框）：

| 寄存器 | 对应变量与含义 |
| :--- | :--- |
| `r0` | `value`（累加和，亦作返回值） |
| `r1` | `&coef[terms]`（数组尾后边界地址，由 `r0 + (terms << 2)` 计算得到） |
| `r2` | `x`（底数，循环中只读） |
| `r3` | `&coef[j]`（当前系数元素指针） |
| `r4` | `power`（当前幂次 $x^j$） |
| `r5` | `coef[j]`（当前读取的系数值） |

---

### Slide 017 · 源码与汇编的三段式结构对应

![Slide 017：Preamble、Iteration 与 Fini 三段代码高亮对照](/assets/slides/02_ilp/slide-017.jpg)

**案例：多项式求值（Example: Polynomial evaluation）**

- **在 ARM 平台上编译（Compiling on ARM）**
- 幻灯片用三种色块将 C 源码与 ARM 汇编逐段一一对应：
  - **绿色区域——序言（Preamble）**：对应函数入口参数处理及 `power = 1; value = 0;` 初始化，汇编为 `cmp`、`ble`、`push`、`mov`、`add`、`movs`、`movs`；
  - **黄色区域——循环迭代（Iteration）**：对应 `for` 循环体，汇编为 `.L3` 标号下的 5 条指令（`ldr`、`cmp`、`mla`、`mul`、`bne`）；
  - **红色区域——收尾返回（Fini）**：对应 `return value;`，汇编为 `pop`、`bx lr` 以及 `.L4` 零项早退分支 `movs r0, #0; bx lr`。
- 右上角红框保留寄存器映射：`r0: value`、`r1: &coef[terms]`、`r2: x`、`r3: &coef[j]`、`r4: power`、`r5: coef[j]`。

---

### Slide 018 · 核心循环体 `.L3` 逐指令解析

![Slide 018：for 循环体编译为 5 条 ARM 汇编指令及逐行注释](/assets/slides/02_ilp/slide-018.jpg)

**案例：多项式求值（Example: Polynomial evaluation）**

- **在 ARM 平台上编译（Compiling on ARM）**
- 聚焦黄色区域的循环体映射关系（白色箭头指示 C 循环直接编译为 `.L3` 汇编段）：

```c
for (int j = 0; j < terms; j++) {
  value += coef[j] * power;
  power *= x;
}
```

```arm
.L3:
  ldr  r5, [r3], #4     // r5 <- coef[j]; j++       (两个操作：访存加载 + 指针自增)
  cmp  r1, r3           // 比较：j < terms?
  mla  r0, r4, r5, r0   // value += r5 * power      (乘法 + 加法)
  mul  r4, r2, r4       // power *= x
  bne  .L3              // 是否重复循环？
```

- 右上角红框寄存器对照：`r0: value`、`r1: &coef[terms]`、`r2: x`、`r3: &coef[j]`、`r4: power`、`r5: coef[j]`。

---

### Slide 019 · 执行 `poly(A, 3, x)`：动态指令流展开（一）

![Slide 019：执行 poly(A, 3, x) 的前段动态指令序列](/assets/slides/02_ilp/slide-019.jpg)

**案例：多项式求值（Example: Polynomial evaluation）**

- **执行 `poly(A, 3, x)`**
- 从处理器视角看到的动态执行指令序列起初依次为序言指令与首轮循环指令：

```arm
cmp   r1, #0
ble   .L4
push  {r4, r5}
mov   r3, r0
add   r1, r0, r1, lsl #2
movs  r4, #1
movs  r0, #0
ldr   r5, [r3], #4
cmp   r1, r3
mla   r0, r4, r5, r0
mul   r4, r2, r4
bne   .L3
...
```

---

### Slide 020 · 执行 `poly(A, 3, x)`：标注 Preamble 与 $j=0$ 迭代

![Slide 020：为动态指令流标注 Preamble 与 J=0 迭代区段](/assets/slides/02_ilp/slide-020.jpg)

**案例：多项式求值（Example: Polynomial evaluation）**

- **执行 `poly(A, 3, x)`**
- 在上一页动态指令流的基础上，用色块清晰标出：
  - **绿色区段——Preamble（序言）**：前 7 条初始化指令；
  - **黄色区段——`J=0 iteration`（第 0 轮迭代）**：紧随其后的 `ldr`、`cmp`、`mla`、`mul`、`bne` 共 5 条指令。

---

### Slide 021 · 执行 `poly(A, 3, x)`：展开全部 3 轮迭代与收尾

![Slide 021：完整展开 poly(A, 3, x) 的动态执行轨迹](/assets/slides/02_ilp/slide-021.jpg)

**案例：多项式求值（Example: Polynomial evaluation）**

- **执行 `poly(A, 3, x)`**
- 右侧继续展开剩余动态指令轨迹，通过一条蓝色弧形箭头将左列末尾 `...` 衔接至右列开头 `...`，完整呈现 3 轮迭代与函数返回：
  - 左列：**Preamble**（绿） $\rightarrow$ **`J=0 iteration`**（黄）；
  - 右列：**`J=1 iteration`**（黄：`ldr`、`cmp`、`mla`、`mul`、`bne`） $\rightarrow$ **`J=2 iteration`**（黄：`ldr`、`cmp`、`mla`、`mul`、`bne`） $\rightarrow$ **Fini**（红：`pop {r4, r5}`、`bx lr`）。

---

### Slide 022 · 执行 `poly(A, 3, x)`：指向当前执行位置

![Slide 022：黑色箭头指向 J=1 迭代首条指令 ldr](/assets/slides/02_ilp/slide-022.jpg)

**案例：多项式求值（Example: Polynomial evaluation）**

- **执行 `poly(A, 3, x)`**
- 在完整动态轨迹图上，**黑色粗箭头指向 `J=1 iteration` 的第一条指令 `ldr r5, [r3], #4`**。这说明尽管静态代码中循环体只有一份，但程序运行到循环中段时，处理器面对的是一连串不断重复展开的动态指令流。

---

### Slide 023 · 软硬件边界：ISA 与微架构

![Slide 023：指令集架构 ISA 与微架构的抽象契约关系](/assets/slides/02_ilp/slide-023.jpg)

**软硬件边界（The software-hardware boundary）**

- **指令集架构**（Instruction Set Architecture, ISA）是硬件与软件之间的**功能契约**：
  - 它规定了每条指令**做什么**（what），而不规定**怎么做**（how）；
  - 示例：有序排列的 x86 指令序列。
- 处理器的**微架构**（Microarchitecture）是 ISA 的**具体实现方式**。
- 经典类比公式（幻灯片底部蓝色高亮）：

$$\text{Arch} : \mu\text{Arch} \;\;::\;\; \text{Interface} : \text{Implementation}$$

即：**体系结构之于微架构，正如接口之于实现**。

---

### Slide 024 · 简单 CPU 模型：四阶段划分

![Slide 024：顺序执行四阶段简单 CPU 模型](/assets/slides/02_ilp/slide-024.jpg)

**简单 CPU 模型（Simple CPU model）**

- 严格按照程序顺序执行指令。
- 将每条指令的执行划分为四个阶段，例如：
  1. **取指**（Fetch）——从内存中获取下一条指令；
  2. **译码**（Decode）——解析指令要执行的操作并读取输入操作数；
  3. **执行**（Execute）——完成必要的算术、逻辑或访存运算；
  4. **提交**（Commit）——将运算结果写回寄存器或内存。
- （注：真实处理器通常包含多得多的流水阶段。）

---

### Slide 025 · 简单 CPU 模型执行演示：初始状态

![Slide 025：简单 CPU 模型准备执行循环指令流](/assets/slides/02_ilp/slide-025.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- 左侧列出展开后的循环动态指令流（两轮 `ldr`、`cmp`、`mla`、`mul`、`bne` 及 `...`）；右侧为包含四个彩色功能槽位的 CPU 框图：**Fetch**（红）、**Decode**（黄）、**Execute**（绿）、**Commit**（蓝）。当前处理器空闲，尚未取入任何指令。

---

### Slide 026 · 简单 CPU 模型执行演示：`ldr` 进入取指（Fetch）

![Slide 026：步骤 1——从内存读取 ldr 指令进入 Fetch](/assets/slides/02_ilp/slide-026.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- 左侧红色箭头指向第一条指令 `ldr r5, [r3], #4`，`ldr` 进入 CPU 的 **Fetch** 槽位（其余三个槽位空闲）。
- 底部注释：**1. 从内存中读取 `ldr r5, [r3], #4`**（原文注记略去逗号：`Read "ldr r5, [r3] #4" from memory`）。

---

### Slide 027 · 简单 CPU 模型执行演示：`ldr` 进入译码（Decode）

![Slide 027：步骤 2——对 ldr 指令译码并读取输入寄存器](/assets/slides/02_ilp/slide-027.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- 左侧黄色箭头指向 `ldr`，该指令推进至 **Decode** 槽位（Fetch、Execute、Commit 均空闲）。
- 底部注释：**2. 对 `ldr r5, [r3], #4` 进行译码，并读取输入寄存器**。

---

### Slide 028 · 简单 CPU 模型执行演示：`ldr` 进入执行（Execute）

![Slide 028：步骤 3——执行访存加载并计算 r3 + 4](/assets/slides/02_ilp/slide-028.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- 左侧绿色箭头指向 `ldr`，该指令推进至 **Execute** 槽位。
- 底部注释：**3. 从 `r3` 指向的内存地址加载数据，并计算 `r3 + 4`**。

---

### Slide 029 · 简单 CPU 模型执行演示：`ldr` 进入提交（Commit）

![Slide 029：步骤 4——将结果写回寄存器 r5 与 r3](/assets/slides/02_ilp/slide-029.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- 左侧蓝色箭头指向 `ldr`，该指令推进至 **Commit** 槽位。
- 底部注释：**4. 将结果数值写入寄存器 `r5` 与 `r3`**。至此第一条指令执行完毕。

---

### Slide 030 · 简单 CPU 模型执行演示：`cmp` 进入取指（Fetch）

![Slide 030：ldr 提交后，第二条指令 cmp 进入 Fetch](/assets/slides/02_ilp/slide-030.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- 直到 `ldr` 完全提交之后，左侧红色箭头才下移指向第二条指令 `cmp r1, r3`，`cmp` 进入 **Fetch** 阶段。

---

### Slide 031 · 简单 CPU 模型执行演示：`cmp` 进入译码（Decode）

![Slide 031：cmp 推进至 Decode 阶段](/assets/slides/02_ilp/slide-031.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- `cmp` 推进至 **Decode** 阶段，读取 `r1` 与 `r3` 的值；其余三个阶段依然处于空闲状态。

---

### Slide 032 · 简单 CPU 模型执行演示：`cmp` 进入执行（Execute）

![Slide 032：cmp 推进至 Execute 阶段](/assets/slides/02_ilp/slide-032.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- `cmp` 推进至 **Execute** 阶段，比较 `r1` 与 `r3` 是否相等；其余三个阶段均空闲。

---

### Slide 033 · 简单 CPU 模型执行演示：`cmp` 进入提交（Commit）

![Slide 033：cmp 推进至 Commit 阶段](/assets/slides/02_ilp/slide-033.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- `cmp` 推进至 **Commit** 阶段，更新条件标志位；其余三个阶段均空闲。

---

### Slide 034 · 简单 CPU 模型执行演示：`mla` 进入取指（Fetch）

![Slide 034：cmp 完成后，第三条指令 mla 才开始进入 Fetch](/assets/slides/02_ilp/slide-034.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- 直到 `cmp` 提交完毕，第三条指令 `mla r0, r4, r5, r0` 才进入 **Fetch** 阶段。整个过程严格串行，同一时刻芯片内仅有一条指令处于活跃状态。

---

### Slide 035 · 简单 CPU 模型的时序图：延迟与吞吐量

![Slide 035：简单 CPU 模型时空图——延迟 4 ns/指令，吞吐量 1 指令/4 ns](/assets/slides/02_ilp/slide-035.jpg)

**在简单 CPU 模型上执行多项式求值（Evaluating polynomial on the simple CPU model）**

- 红色设问：**这台处理器有多快？延迟（Latency）是多少？吞吐量（Throughput）是多少？**
- 时序图横轴为时间（TIME），每格代表 `1 ns`，纵轴为四个阶段（Fetch、Decode、Execute、Commit）：
  - 第 1–4 ns：`ldr` 沿对角线依次占用 Fetch $\rightarrow$ Decode $\rightarrow$ Execute $\rightarrow$ Commit；
  - 第 5–8 ns：`cmp` 沿对角线依次占用四个阶段；
  - 第 9–10 ns：`mla` 开始进入 Fetch 与 Decode，后续以 `...` 延续。
- 性能指标（图底蓝色标注）：
  - **延迟（Latency）** $= 4\text{ ns / instr}$
  - **吞吐量（Throughput）** $= 1\text{ instr / }4\text{ ns}$

---

### Slide 036 · 简单 CPU 模型极其浪费硬件资源

![Slide 036：时空图红色填充揭示高达 75% 的空闲硬件资源浪费](/assets/slides/02_ilp/slide-036.jpg)

**简单 CPU 非常浪费资源（Simple CPU is very wasteful）**

- 将上一页时序图中所有未被占用的空格全部标红，醒目标注为 **空闲硬件**（Idle Hardware）。
- 在每个 `1 ns` 时钟周期里，4 个硬件阶段中有 3 个完全闲置——**75% 的硬件电路都在空转**。

---

## 三、指令流水线与冒险处理（Slides 037–065）

### Slide 037 · 章节过渡：流水线技术

![Slide 037：章节标题——流水线（Pipelining）](/assets/slides/02_ilp/slide-037.jpg)

**流水线（Pipelining）**

---

### Slide 038 · 流水线原理演示（周期 1）：`ldr` 取指

![Slide 038：流水线周期 1——ldr 进入 Fetch](/assets/slides/02_ilp/slide-038.jpg)

**流水线通过指令级并行让 CPU 保持忙碌（Pipelining keeps CPU busy through instruction-level parallelism）**

- **核心思想**：立即开始处理下一条指令（Start on the next instruction immediately）。
- 周期 1：`ldr` 进入 **Fetch** 阶段。

---

### Slide 039 · 流水线原理演示（周期 2）：`cmp` 取指、`ldr` 译码

![Slide 039：流水线周期 2——cmp 进入 Fetch，ldr 推进至 Decode](/assets/slides/02_ilp/slide-039.jpg)

**流水线通过指令级并行让 CPU 保持忙碌**

- **核心思想**：立即开始处理下一条指令。
- 周期 2：`ldr` 推进至 **Decode**，同时不等待其完成，立即将下一条指令 `cmp` 取入 **Fetch**。

---

### Slide 040 · 流水线原理演示（周期 3）：三条指令重叠执行

![Slide 040：流水线周期 3——mla 取指、cmp 译码、ldr 执行](/assets/slides/02_ilp/slide-040.jpg)

**流水线通过指令级并行让 CPU 保持忙碌**

- **核心思想**：立即开始处理下一条指令。
- 周期 3：`mla` 位于 **Fetch**，`cmp` 位于 **Decode**，`ldr` 位于 **Execute**，三条指令在流水线中并发推进。

---

### Slide 041 · 流水线原理演示（周期 4）：流水线满载

![Slide 041：流水线周期 4——mul 取指、mla 译码、cmp 执行、ldr 提交](/assets/slides/02_ilp/slide-041.jpg)

**流水线通过指令级并行让 CPU 保持忙碌**

- **核心思想**：立即开始处理下一条指令。
- 周期 4：四个阶段全部填满——**Fetch** 为 `mul`，**Decode** 为 `mla`，**Execute** 为 `cmp`，**Commit** 为 `ldr`。

---

### Slide 042 · 流水线原理演示（周期 5）：持续满载推进

![Slide 042：流水线周期 5——bne 取指、mul 译码、mla 执行、cmp 提交](/assets/slides/02_ilp/slide-042.jpg)

**流水线通过指令级并行让 CPU 保持忙碌**

- **核心思想**：立即开始处理下一条指令。
- 周期 5：**Fetch** 为 `bne`，**Decode** 为 `mul`，**Execute** 为 `mla`，**Commit** 为 `cmp`。每个时钟周期都有一条指令完成提交。

---

### Slide 043 · 流水线原理演示（周期 6）：无缝进入下一轮迭代

![Slide 043：流水线周期 6——下一轮 ldr 取指、bne 译码、mul 执行、mla 提交](/assets/slides/02_ilp/slide-043.jpg)

**流水线通过指令级并行让 CPU 保持忙碌**

- **核心思想**：立即开始处理下一条指令。
- 周期 6：**Fetch** 为下一轮循环的 `ldr`，**Decode** 为 `bne`，**Execute** 为 `mul`，**Commit** 为 `mla`。

---

### Slide 044 · 流水线 CPU 时序图：4 倍吞吐量加速

![Slide 044：流水线 CPU 时空图——延迟仍为 4 ns，吞吐量提升至 1 指令/ns（4X 加速）](/assets/slides/02_ilp/slide-044.jpg)

**在流水线 CPU 上执行多项式求值（Evaluating polynomial on the pipelined CPU）**

- 红色设问：**这台处理器有多快？延迟？吞吐量？**
- 时序图显示，经过前 3 ns 的流水线装填期（左下角 6 个红色空闲格）后，从第 4 ns 起所有四个阶段完全满载运行。
- 性能指标（图底蓝色标注）：
  - **延迟（Latency）** $= 4\text{ ns / instr}$（单条指令延迟并未缩短）；
  - **吞吐量（Throughput）** $= 1\text{ instr / ns}$；
  - **4 倍加速！（4X speedup!）**

---

### Slide 045 · 加速源自流水线并行

![Slide 045：稳态下处理器同一时刻并发处理 4 条指令](/assets/slides/02_ilp/slide-045.jpg)

**通过流水线并行实现加速（Speedup achieved through pipeline parallelism）**

- 时序图红框圈出第 4、第 5 两个稳态周期列，红色标注指出：**处理器同一时刻并行处理 4 条指令**（Processor works on 4 instructions at a time）。

---

### Slide 046 · 流水线的局限性

![Slide 046：指令并非彼此独立——各类冒险制约流水线并行](/assets/slides/02_ilp/slide-046.jpg)

**流水线的局限性（Limitations of pipelining）**

- 并行需要彼此独立的工作。
- **问**：指令之间是相互独立的吗？
- **答**：**不是！**许多可能出现的**冒险**（Hazards）会制约并行性……

---

### Slide 047 · 数据冒险（Data Hazards）

![Slide 047：数据冒险判定条件——后继指令不得读取前驱指令写入的数据](/assets/slides/02_ilp/slide-047.jpg)

**数据冒险（Data hazards）**

```arm
ldr ra, [rb], #4  // ra <- Memory[rb]; rb <- rb + 4
cmp rc, rd        // rc <- rd == re
```

（注：原讲义注释中 `rc <- rd == re` 为笔误，实际 ARM `cmp rc, rd` 比较 `rc` 与 `rd` 并将结果写入条件标志位。）

- **问**：CPU 何时可以将 `cmp` 流水线化地紧跟在 `ldr` 之后执行？
- 左侧给出理想流水线排布表（`ldr` 与 `cmp` 错开 1 周期依次通过 Fetch、Decode、Execute、Commit）。
- **答：当两条指令使用不同寄存器时**
  - 具体而言，当 `cmp` 不读取任何由 `ldr` 写入的数据时；
  - 例如：`rb != rd`（且 `ra != rc`、`ra != rd`、`rb != rc`）。

---

### Slide 048 · 处理数据冒险：流水线停顿（步骤 1）

![Slide 048：数据冒险停顿步骤 1——ldr 写入 r3，cmp 紧随读取 r3](/assets/slides/02_ilp/slide-048.jpg)

**处理数据冒险：停顿流水线（Dealing with data hazards: Stalling the pipeline）**

- **无法直接将 `cmp` 紧跟流水线化（因为 `ldr` 写入了 `r3`）**。
- 左侧汇编代码中，红色弧形箭头标出从 `ldr r5, [r3], #4` 的 `[r3]` 指向 `cmp r1, r3` 的 `r3` 的真数据依赖；当前周期 `ldr` 位于 **Fetch** 阶段。

---

### Slide 049 · 处理数据冒险：流水线停顿（步骤 2）

![Slide 049：数据冒险停顿步骤 2——ldr 进入 Decode，cmp 进入 Fetch 产生疑问](/assets/slides/02_ilp/slide-049.jpg)

**处理数据冒险：停顿流水线（Dealing with data hazards: Stalling the pipeline）**

- **无法直接将 `cmp` 紧跟流水线化（因为 `ldr` 写入了 `r3`）**。
- `ldr` 推进至 **Decode** 阶段，`cmp` 进入 **Fetch** 阶段并标注醒目的红色问号 `??`：如果 `cmp` 下一周期直接进入译码读取 `r3`，此时 `ldr` 尚未把更新后的 `r3 + 4` 写回寄存器文件。

---

### Slide 050 · 处理数据冒险：流水线停顿（步骤 3）

![Slide 050：数据冒险停顿步骤 3——mla 取指、cmp 译码、ldr 执行](/assets/slides/02_ilp/slide-050.jpg)

**处理数据冒险：停顿流水线（Dealing with data hazards: Stalling the pipeline）**

- **无法直接将 `cmp` 紧跟流水线化（因为 `ldr` 写入了 `r3`）**。
- 当前周期 `ldr` 正在 **Execute** 阶段计算 `r3 + 4`，`cmp` 停留在 **Decode** 阶段等待最新 `r3`，`mla` 位于 **Fetch** 阶段。

---

### Slide 051 · 处理数据冒险：注入气泡（NOP）

![Slide 051：数据冒险停顿步骤 4——在 Execute 阶段注入气泡（NOP）](/assets/slides/02_ilp/slide-051.jpg)

**处理数据冒险：停顿流水线（Dealing with data hazards: Stalling the pipeline）**

- **无法直接将 `cmp` 紧跟流水线化（因为 `ldr` 写入了 `r3`）**。
- 当前周期 `ldr` 推进至 **Commit** 阶段写回 `r3`；为阻止 `cmp` 使用旧数据，硬件强制让 `cmp` 继续滞留在 **Decode**、`mla` 滞留在 **Fetch**，并在 **Execute** 阶段中画出一朵白色气泡云。
- 底部标注：**向流水线中注入一个“气泡”（NOP 空操作）**（Inject a "bubble" (NOP) into the pipeline）。

---

### Slide 052 · 处理数据冒险：`ldr` 提交后 `cmp` 恢复推进

![Slide 052：数据冒险停顿步骤 5——ldr 提交完成后 cmp 进入 Execute，气泡移至 Commit](/assets/slides/02_ilp/slide-052.jpg)

**处理数据冒险：停顿流水线（Dealing with data hazards: Stalling the pipeline）**

- **无法直接将 `cmp` 紧跟流水线化（因为 `ldr` 写入了 `r3`）**。
- 当前周期 `ldr` 已完成提交并将新 `r3` 写回寄存器堆，流水线恢复流动：`mul` 进入 **Fetch**，`mla` 进入 **Decode**，`cmp` 进入 **Execute**，而刚才注入的气泡（NOP）向前移至 **Commit**。
- 底部标注：**一旦 `ldr` 完成提交，`cmp` 便继续推进**（`cmp` proceeds once `ldr` has committed）。

---

### Slide 053 · 停顿会导致性能下降

![Slide 053：停顿气泡使稳态并发度从 4 条指令降至 3 条指令](/assets/slides/02_ilp/slide-053.jpg)

**停顿会拉低性能（Stalling degrades performance）**

- 时序图展示了停顿后的代价：第 4 周期 Execute 出现粉红色气泡格、第 5 周期 Commit 出现粉红色气泡格（且每一轮迭代的 `ldr` $\rightarrow$ `cmp` 都会重复产生气泡）。
- 红色方框圈出受气泡影响的周期列，右上角红字标注：**处理器同一时刻仅能处理 3 条指令**（而非满载的 4 条）。
- 底部要点：
  - **但停顿有时是不可避免的**；
  - 例如：长延迟指令（除法运算 `divide`、缓存未命中 `cache miss`）。

---

### Slide 054 · 处理数据冒险：数据前递（Forwarding）

![Slide 054：数据前递路径——将 Execute 产出的 r3+4 直接旁路送回下条指令的 Execute 输入](/assets/slides/02_ilp/slide-054.jpg)

**处理数据冒险：数据前递（Dealing with data hazards: Forwarding data）**

- **等一下……数据在 Execute 阶段结束后就已经就绪了！**
- 框图展示了硬件旁路（Bypass / Forwarding）机制：`ldr` 在 **Execute** 阶段刚算出 `r3 + 4`，通过一条黑色弧形前递通路，直接将 `r3 + 4` 绕过寄存器堆送回 **Execute** 阶段入口，供紧随其后正位于 **Decode** 阶段的 `cmp`（需要 `r3` 与 `r1`）在下一周期立即使用（图中 Fetch 槽位可见下一条待取指令 `mla`/`mul` 推进）。
- **数据前递能够消除许多（但并非全部）流水线停顿**。

---

### Slide 055 · 前递恢复满载流水线并行

![Slide 055：启用前递后恢复每周期并发 4 条指令的满载吞吐量](/assets/slides/02_ilp/slide-055.jpg)

**通过流水线并行实现加速（Speedup achieved through pipeline parallelism）**

- 消除气泡后的时序图恢复为完全紧凑的满载排布。
- 红色方框再次圈出稳态周期，红字标注：**处理器同一时刻重新处理 4 条指令**（带笑脸符号 ☺）。

---

### Slide 056 · 流水线并非没有代价：前递通路的扩展瓶颈

![Slide 056：深层多单元流水线中错综复杂的前递旁路网](/assets/slides/02_ilp/slide-056.jpg)

**流水线并非免费的！（Pipelining is not free!）**

- **问**：数据前递机制的可扩展性如何？
- **答**：**并不好……在深层且复杂的流水线中需要大量前递通路**。
- 示意图展示了一个略微加深的流水线——在 Decode 与 Commit 之间包含两级串行的 `Execute` 阶段以及并行的 `Mem` 阶段，黑色箭头构成了一张密密麻麻的交叉旁路网络（6 条以上回环连线），不仅大幅增加多路选择器延迟与布线复杂度，还推高功耗与面积开销。

---

### Slide 057 · 控制冒险与投机执行

![Slide 057：控制冒险的本质——分支指令重定向控制流](/assets/slides/02_ilp/slide-057.jpg)

**控制冒险 + 投机执行（Control hazards + Speculation）**

- 程序在表观上必须按程序顺序执行 $\rightarrow$ **所有指令在控制流上都依赖于之前的指令**。
- 大多数指令都隐式地顺序执行下一条指令……
- **但分支指令（branches）会将执行重定向到新的位置**。

---

### Slide 058 · 处理控制冒险：冲刷流水线（步骤 1）

![Slide 058：静态指令布局中 bne 进入 Fetch](/assets/slides/02_ilp/slide-058.jpg)

**处理控制冒险：冲刷流水线（Dealing with control hazards: Flushing the pipeline）**

- **如果我们总是默认取下一条紧邻的指令会怎样？**
- 左侧展示了程序在内存中的**静态指令序列**（Static instruction sequence, i.e., program layout in memory）：黄色块为循环体 `ldr`、`cmp`、`mla`、`mul`、`bne .L3`，紧邻其下的红色块为循环结束后的 `pop {r4, r5}` 与 `bx lr`。
- 当前周期：`bne` 进入 **Fetch**，`mul` 在 **Decode**，`mla` 在 **Execute**，`cmp` 在 **Commit**。

---

### Slide 059 · 处理控制冒险：冲刷流水线（步骤 2）

![Slide 059：顺序预取导致循环外的 pop 指令被取入 Fetch](/assets/slides/02_ilp/slide-059.jpg)

**处理控制冒险：冲刷流水线（Dealing with control hazards: Flushing the pipeline）**

- **如果我们总是默认取下一条紧邻的指令会怎样？**
- 此时 `bne` 刚刚推进到 **Decode**，尚未判断分支是否跳转；流水线机械地按静态顺序将 `pop {r4, r5}` 取入了 **Fetch**（`mul` 位于 Execute，`mla` 位于 Commit）。

---

### Slide 060 · 处理控制冒险：发现取错指令

![Slide 060：bne 在 Execute 阶段判定循环未结束，已取入的 pop 与 bx 全部错误](/assets/slides/02_ilp/slide-060.jpg)

**处理控制冒险：冲刷流水线（Dealing with control hazards: Flushing the pipeline）**

- **如果我们总是默认取下一条紧邻的指令会怎样？**
- 当前周期：`bne` 在 **Execute** 阶段完成判定，发现循环尚未结束、应当跳回 `.L3`！但此时 `pop` 已经进入 **Decode**、`bx` 已经进入 **Fetch**（均以醒目红字标出）。
- 底部提示：**糟糕！我们取错了指令！（循环尚未结束）**（Whoops! We fetched the wrong instructions! (Loop not finished)）。

---

### Slide 061 · 处理控制冒险：冲刷错误指令并重定向取指

![Slide 061：清空 Decode 与 Execute 中的错误指令，从 .L3 重新取指 ldr](/assets/slides/02_ilp/slide-061.jpg)

**处理控制冒险：冲刷流水线（Dealing with control hazards: Flushing the pipeline）**

- **如果我们总是默认取下一条紧邻的指令会怎样？**
- 硬件必须**冲刷**（Flush）掉错误路径上的 `pop` 与 `bx`——图中 **Decode** 与 **Execute** 槽位变为两朵气泡云；`bne` 进入 **Commit**；同时 Fetch 指针重新指回循环顶部（标注 Next loop iteration），开始重新取入下一轮迭代的 `ldr`。

---

### Slide 062 · 流水线冲刷严重摧毁性能

![Slide 062：每次分支冲刷产生大量浪费槽位，并发度跌至 2 到 3 条指令](/assets/slides/02_ilp/slide-062.jpg)

**流水线冲刷摧毁性能（Pipeline flushes destroy performance）**

- 时序图显示：`bne` 之后紧跟的 2 个周期在 Fetch 阶段被作废，这股空洞随后沿斜线向下波及 Decode、Execute 与 Commit（图中以连续红色空块与叠加红框标出）。
- 右上角红字标注：**处理器同一时刻仅能处理 2 或 3 条指令**。
- 底部要点：**随着流水线变深，冲刷惩罚（Penalty）会持续增大**。

---

### Slide 063 · 处理控制冒险：投机执行（分支预测）

![Slide 063：现代处理器在取指阶段即进行高精度分支投机预测](/assets/slides/02_ilp/slide-063.jpg)

**处理控制冒险：投机执行！（Dealing with control hazards: Speculation!）**

- 处理器不会坐等分支指令执行完毕。
- 相反，它们会**投机**（speculate，即猜测）下一步要跳转到哪里，并立即开始取指。
- 现代处理器采用了极为精密的预测机制：
  - 例如：早在 **Fetch（取指）阶段**就进行投机预测——甚至在处理器译码获知当前指令究竟是不是一条分支指令之前！
  - 分支预测准确率可达 **$>95\%$**。
- 尽管如此，**分支预测错误**（branch mis-speculation）依然是制约性能的重大问题。

---

### Slide 064 · 流水线技术小结

![Slide 064：流水线总结——吞吐量上限、各类开销与典型深度上限 N≈15](/assets/slides/02_ilp/slide-064.jpg)

**流水线小结（Pipelining Summary）**

- 流水线是一种简洁而高效的提升吞吐量的方法：
  - $N$ 级流水线最高可提供 $N\times$ 的加速比。
- 但流水线存在明显上限：
  - 由于各类冒险的存在，很难让流水线持续保持满载；
  - 在深流水线中，数据前递的硬件代价高昂；
  - 在深流水线中，流水线冲刷的性能惩罚高昂。
- $\rightarrow$ **流水线技术已无处不在，但其深度通常在 $N \approx 15$ 级左右触顶**。

---

### Slide 065 · 软件视角的启示（一）：顺序 vs. 乱序处理器

![Slide 065：软件启示——简单顺序流水线对指令排布极度敏感，而现代 CPU 几乎全为乱序](/assets/slides/02_ilp/slide-065.jpg)

**软件启示（Software Takeaways）**

- 采用简单“**顺序**”（in-order）流水线的处理器对运行“好代码”（good code）极其敏感：
  - 编译器必须针对特定型号的 CPU 精细排布指令；
  - 往往需要底层汇编手工调优（Low-level assembly hacking）。
- ……但如今采用顺序执行的 CPU 已寥寥无几：
  - 仅见于嵌入式、超低功耗等特定应用领域。
- 相反，**几乎所有现代 CPU 都是“乱序执行”**（out-of-order）的：
  - 即使在传统的“低功耗领域”（例如移动设备处理器）中也是如此。

---

## 四、数据流模型与乱序执行（Slides 066–091）

### Slide 066 · 章节过渡：乱序执行

![Slide 066：章节标题——乱序执行（Out-of-Order Execution）](/assets/slides/02_ilp/slide-066.jpg)

**乱序执行（Out-of-Order Execution）**

---

### Slide 067 · 借助数据流提升并行性

![Slide 067：数据流通过消除伪依赖、仅保留写后读真依赖来释放并行性](/assets/slides/02_ilp/slide-067.jpg)

**借助数据流提升并行性（Increasing parallelism via dataflow）**

- 并行度受限于大量**伪依赖**（false dependencies），其中最主要的就是串行程序顺序。
- **数据流**（Dataflow）只追踪指令之间**真正的数据依赖关系**：
  - **真依赖**（True dependence）：**写后读**（read-after-write, RAW）。
- **核心结论**：**数据流通过消除不必要的依赖关系来提升并行性**。

---

### Slide 068 · 案例：多项式求值的单轮循环数据流图

![Slide 068：单轮多项式求值循环的真数据依赖与数据流图](/assets/slides/02_ilp/slide-068.jpg)

**案例：多项式求值中的数据流（Example: Dataflow in polynomial evaluation）**

- 左侧汇编代码中红色箭头标出了单轮循环内部的真数据依赖：
  - `ldr` 写入 `r3` $\rightarrow$ `cmp` 读取 `r3`；
  - `ldr` 写入 `r5` $\rightarrow$ `mla` 读取 `r5`；
  - `cmp` 写入条件码 $\rightarrow$ `bne` 读取条件码。
- 右侧对应的**单轮循环数据流图**（大括号标注 `Loop iteration`）：
  - 顶层有两个无前驱、可立即并行启动的节点：`ldr` 与 `mul`（`mul` 仅读取本轮开始前的 `r2` 和 `r4`，与 `ldr` 完全独立！）；
  - `ldr` 向下连向 `cmp` 与 `mla`；
  - `cmp` 向下连向 `bne`。

---

### Slide 069 · 案例：跨越多次迭代的完整数据流图

![Slide 069：跨循环迭代的数据依赖与无限展开的数据流图](/assets/slides/02_ilp/slide-069.jpg)

**案例：多项式求值中的数据流（Example: Dataflow in polynomial evaluation）**

- 左侧汇编中红橙渐变箭头标出跨迭代的数据依赖（循环携带依赖，Loop-carried dependencies）：
  - 第 $i$ 轮 `ldr` 更新 `r3` $\rightarrow$ 第 $i+1$ 轮 `ldr` 读取 `[r3]`；
  - 第 $i$ 轮 `mla` 更新 `r0` $\rightarrow$ 第 $i+1$ 轮 `mla` 累加 `r0`；
  - 第 $i$ 轮 `mul` 更新 `r4` $\rightarrow$ 第 $i+1$ 轮 `mla` 读取 `r4`；
  - 第 $i$ 轮 `mul` 更新 `r4` $\rightarrow$ 第 $i+1$ 轮 `mul` 读取 `r4`。
- 右侧将这些边连接起来，形成跨越多轮迭代的纵深数据流图：可见 **`ldr` 链**、**`mla` 链**、**`mul` 链**三条纵向递归链彼此并行推进，同时 `ldr` 向当轮 `cmp`/`mla` 馈送数据，`mul` 向下一轮 `mla` 馈送新的 `power`。

---

### Slide 070 · 案例设定：理想数据流执行的性能模型

![Slide 070：数据流执行假设——各指令执行周期与核心问题](/assets/slides/02_ilp/slide-070.jpg)

**案例：多项式求值的数据流执行（Example: Dataflow polynomial execution）**

- **模型假设**：仅考察执行阶段（Execution only），假设拥有完美调度能力与无限数量的功能执行单元：
  - `ldr`、`mul` 的执行延迟为 **2 个周期**；
  - `cmp`、`bne` 的执行延迟为 **1 个周期**；
  - `mla` 的执行延迟为 **3 个周期**。
- **问**：数据流执行能否加速程序？能加速多少？
- **问**：性能瓶颈究竟在哪里？

---

### Slide 071 · 数据流执行时序推演（步 1）：首轮 `ldr`

![Slide 071：周期 1–2 执行第 1 轮 ldr](/assets/slides/02_ilp/slide-071.jpg)

**数据流执行时序推演（周期 1–16，纵轴向下为时间 TIME）**

- 第 1 轮迭代的 `ldr`（耗时 2 周期）在**周期 1–2**执行。右下角列出循环体 5 条汇编指令以供对照。

---

### Slide 072 · 数据流执行时序推演（步 2）：首轮 `cmp`

![Slide 072：周期 3 执行第 1 轮 cmp，依赖 ldr 产出的 r3](/assets/slides/02_ilp/slide-072.jpg)

**数据流执行时序推演**

- 第 1 轮 `ldr` 于周期 2 结束并产出新 `r3` 后，第 1 轮 `cmp`（耗时 1 周期）随即在**周期 3**执行（红箭头表示 `ldr` $\rightarrow$ `cmp` 的 `r3` 依赖）。

---

### Slide 073 · 数据流执行时序推演（步 3）：首轮 `mla`

![Slide 073：周期 3–5 执行第 1 轮 mla，与 cmp 并行启动](/assets/slides/02_ilp/slide-073.jpg)

**数据流执行时序推演**

- 第 1 轮 `mla`（耗时 3 周期）同样仅依赖 `ldr` 产出的 `r5`，因此在**周期 3–5**与 `cmp` 并行执行（红箭头表示 `ldr` $\rightarrow$ `mla` 的 `r5` 依赖）。

---

### Slide 074 · 数据流执行时序推演（步 4）：首轮 `mul` 与 `ldr` 同时启动

![Slide 074：周期 1–2 执行第 1 轮 mul，与第 1 轮 ldr 完全并行](/assets/slides/02_ilp/slide-074.jpg)

**数据流执行时序推演**

- 第 1 轮 `mul`（耗时 2 周期）不依赖本轮任何先前指令，因此早在**周期 1–2**即与第 1 轮 `ldr` 完全并行执行！

---

### Slide 075 · 数据流执行时序推演（步 5）：首轮 `bne`

![Slide 075：周期 4 执行第 1 轮 bne，至此第 1 轮 5 条指令全部排布完成](/assets/slides/02_ilp/slide-075.jpg)

**数据流执行时序推演**

- 第 1 轮 `cmp` 于周期 3 结束后，第 1 轮 `bne`（耗时 1 周期）在**周期 4**执行（红箭头标出 `cmp` $\rightarrow$ `bne` 的条件码依赖）。至此第 1 轮（粉红色）5 条指令的理想数据流排布全部完成，总跨度为周期 1–5。

---

### Slide 076 · 数据流执行时序推演（步 6）：叠加第 2 轮迭代

![Slide 076：加入第 2 轮迭代（橙黄色），揭示跨迭代高度重叠执行](/assets/slides/02_ilp/slide-076.jpg)

**数据流执行时序推演**

- 加入第 2 轮迭代（橙黄色），所有跨迭代依赖均清晰可见：
  - 第 2 轮 `ldr` 与第 2 轮 `mul` 仅依赖第 1 轮对应的 `ldr`/`mul`，因此早在**周期 3–4**便与第 1 轮的 `cmp`/`bne`/`mla` 同时启动；
  - 第 2 轮 `cmp` 在**周期 5**执行，第 2 轮 `bne` 在**周期 6**执行；
  - **关键观察**：虽然第 2 轮 `ldr`（周期 4 结束）与第 1 轮 `mul`（周期 2 结束）早已就绪，但第 2 轮 `mla` 必须等待第 1 轮 `mla` 产出累加值 `r0`（周期 5 结束），故只能在**周期 6–8**执行。

---

### Slide 077 · 数据流执行时序推演（步 7）：叠加第 3 轮迭代

![Slide 077：加入第 3 轮迭代（浅黄色），mla 链开始明显滞后于 ldr 与 mul 链](/assets/slides/02_ilp/slide-077.jpg)

**数据流执行时序推演**

- 加入第 3 轮迭代（浅黄色）：
  - 第 3 轮 `ldr` 与 `mul` 在**周期 5–6**执行，`cmp` 在**周期 7**，`bne` 在**周期 8**；
  - 而第 3 轮 `mla` 受限于第 2 轮 `mla` 的 3 周期串行链，被推迟到**周期 9–11**执行。`ldr`/`mul` 链（每轮 2 周期）与 `mla` 链（每轮 3 周期）之间的进度差开始拉大。

---

### Slide 078 · 数据流执行时序推演（步 8）：多轮迭代展开全景

![Slide 078：8 轮迭代数据流全景图——ldr 与 mul 每 2 周期推进一轮，mla 链每 3 周期推进一轮](/assets/slides/02_ilp/slide-078.jpg)

**数据流执行时序推演（多轮迭代全景）**

- 彩色图谱展开至第 8 轮迭代（周期 1–16）：
  - 最左侧 `ldr` 链与最右侧 `mul` 链均以**每 2 周期一轮**的节拍紧密无缝推进，`cmp` 与 `bne` 紧随 `ldr` 之后；
  - 而中右方的 **`mla` 链**严格按**每 3 周期一轮**（周期 3–5、6–8、9–11、12–14、15–17……）串行推进，所有依赖箭头不断向右下方拉长倾斜——**`mla` 链牢牢锁死了整个循环的执行速率**。

---

### Slide 079 · 数据流执行性能结论：延迟受限

![Slide 079：数据流性能结论——每轮 3 周期，IPC = 5/3 ≈ 1.67，受 mla 延迟制约](/assets/slides/02_ilp/slide-079.jpg)

**案例：多项式求值的数据流执行（Example: Dataflow polynomial execution）**

- **问**：数据流执行是否加速了程序？加速了多少？
  - **是的！每轮循环迭代仅需 3 个周期（3 cycles / loop iteration）**；
  - **每周期执行指令数**（Instructions per cycle, IPC）$= \frac{5}{3} \approx 1.67$（对比完美单发射流水线的 $\text{IPC} = 1$）。
- **问**：性能瓶颈是什么？
  - **`mla`**：每条 `mla` 都依赖于前一条 `mla` 的结果，且耗时 3 个周期；
  - $\rightarrow$ **该程序属于延迟受限型**（latency-bound）。

---

### Slide 080 · 延迟下界（Latency Bound）与关键路径

![Slide 080：延迟下界与数据流图中的关键路径概念](/assets/slides/02_ilp/slide-080.jpg)

**延迟下界（Latency Bound）**

- 什么是计算的“**关键路径**”（critical path）？
  - 即数据流图中**跨越多次迭代的最长依赖路径**；
  - 例如上一页中的 `mla` 链（在更一般的情况下也可能由多条不同操作串联组成）。
- **关键路径决定了程序能达到的最高性能上限**。
- 真实的 CPU 未必总能恰好触及延迟下界，但这一概念是非常有用的心智模型与程序性能分析工具。

---

### Slide 081 · 乱序执行的核心理念

![Slide 081：乱序执行通过数据流顺序执行同时维持顺序假象](/assets/slides/02_ilp/slide-081.jpg)

**乱序执行（OoO）借助数据流提升并行性（Out-of-order (OoO) execution uses dataflow to increase parallelism）**

- **核心思想**：**按照数据流顺序执行程序，同时对外维持串行顺序执行的假象**。

---

### Slide 082 · 高层乱序执行微架构框图

![Slide 082：高层 OoO 微架构——顺序前端、指令缓冲区与乱序执行、顺序提交](/assets/slides/02_ilp/slide-082.jpg)

**高层乱序执行（OoO）微架构（High-level OoO microarchitecture）**

- 框图将 CPU 划分为三大区段（底部大括号清晰标出顺序/乱序边界）：
  1. **前端顺序区（In-order）**：**Fetch**（取指） $\rightarrow$ **Decode**（译码），译码后的指令按程序顺序送入粉红色的**指令缓冲区**（Instruction Buffer，在真实处理器中对应重排序缓冲区 ROB 与保留站/发射队列）；
  2. **核心乱序区（Out-of-order）**：**Execute**（执行）模块通过双向箭头与指令缓冲区相连，随时挑选操作数就绪的指令乱序发射执行，并将结果写回缓冲区；
  3. **后端顺序区（In-order）**：**Commit**（提交）模块严格按照程序顺序从指令缓冲区尾部取出已执行完毕的指令并提交体系结构状态。

---

### Slide 083 · 乱序被隐藏在顺序前端与顺序提交之后

![Slide 083：指令流按顺序进出指令缓冲区，中间执行完全乱序](/assets/slides/02_ilp/slide-083.jpg)

**乱序执行隐藏在顺序前端与顺序提交之后（OoO is hidden behind in-order frontend & commit）**

- 图中展示标有指令圆圈（如指令 `C` 正在进入 **Fetch**，此前指令 `A`、`B` 已依次进入）流经整个微架构的过程。
- **核心原则**：**指令只能按程序顺序进入和离开指令缓冲区；至于在这两者之间以何种顺序执行，一切皆有可能！**（Instructions only enter & leave instruction buffer in program order; all bets are off in between!）

---

### Slide 084 · 案例设定：乱序 CPU 上的多项式求值

![Slide 084：假设完美前递与分支预测，考察 OoO 流水线上的多项式求值](/assets/slides/02_ilp/slide-084.jpg)

**案例：乱序执行多项式求值（Example: OoO polynomial evaluation）**

- **问**：乱序执行是否加速了程序？加速了多少？
- **问**：性能瓶颈是什么？
- **前提假设**：具备**完美的数据前递与完美的分支预测**（Assume perfect forwarding & branch prediction）。

---

### Slide 085 · 单发射 OoO 流水线时序图（步 1）：`ldr`

![Slide 085：单发射 OoO 时序图步 1——第 1 轮 ldr 完成取指译码、2 周期执行与提交](/assets/slides/02_ilp/slide-085.jpg)

**案例：乱序执行多项式求值流水线图（Example: OoO polynomial evaluation pipeline diagram）**

- 图表纵轴合并为三行：**Fetch & Decode**（1 周期）、**Execute**（按各指令延迟：2/1/3 周期）、**Commit**（1 周期），横轴向右为时间（TIME）。
- 第 1 轮 `ldr`（粉红色）于第 1 周期 Fetch & Decode、第 2–3 周期 Execute、第 4 周期 Commit。

---

### Slide 086 · 单发射 OoO 流水线时序图（步 2）：加入 `cmp`

![Slide 086：单发射 OoO 时序图步 2——cmp 第 2 周期取指译码，第 4 周期执行，第 5 周期提交](/assets/slides/02_ilp/slide-086.jpg)

**案例：乱序执行多项式求值流水线图**

- `cmp` 于第 2 周期 Fetch & Decode，等待 `ldr` 于第 3 周期执行完成后，于第 4 周期 Execute、第 5 周期 Commit。

---

### Slide 087 · 单发射 OoO 流水线时序图（步 3）：加入 `mla`

![Slide 087：单发射 OoO 时序图步 3——mla 需等 Execute 槽位空闲至第 5–7 周期执行](/assets/slides/02_ilp/slide-087.jpg)

**案例：乱序执行多项式求值流水线图**

- `mla` 于第 3 周期 Fetch & Decode；尽管其数据在 `ldr` 完成后就已就绪，但由于当前处理器**仅有一条执行通道**（单发射），且第 4 周期被 `cmp` 占用，`mla` 被迫推迟至第 5–7 周期 Execute，随后于第 8 周期 Commit。

---

### Slide 088 · 单发射 OoO 流水线时序图（步 4）：加入 `mul`

![Slide 088：单发射 OoO 时序图步 4——mul 被迫排在 mla 之后至第 8–9 周期执行](/assets/slides/02_ilp/slide-088.jpg)

**案例：乱序执行多项式求值流水线图**

- `mul` 于第 4 周期 Fetch & Decode，同样因为唯一的 Execute 通道被 `mla` 占满，只能排在第 8–9 周期 Execute，并于第 10 周期 Commit。

---

### Slide 089 · 单发射 OoO 流水线时序图（步 5）：加入 `bne`

![Slide 089：单发射 OoO 时序图步 5——bne 于第 10 周期执行、第 11 周期提交](/assets/slides/02_ilp/slide-089.jpg)

**案例：乱序执行多项式求值流水线图**

- `bne` 于第 5 周期 Fetch & Decode，在第 10 周期 Execute、第 11 周期 Commit。第 1 轮迭代（粉红色）的 5 条指令在 Execute 行中完全排成一条首尾相接的直线。

---

### Slide 090 · 单发射 OoO 流水线时序图（步 6）：多轮迭代展开

![Slide 090：单发射 OoO 展开多轮迭代——前端快速堆积，执行阶段完全串行阻塞](/assets/slides/02_ilp/slide-090.jpg)

**案例：乱序执行多项式求值流水线图**

- 继续展开第 2 轮（橙黄）、第 3 轮（浅黄）乃至第 4 轮（浅绿）的取指译码：前端每周期不断送入新指令，但 Execute 行被单条通道彻底塞满，第 2 轮 `ldr` 直到第 11–12 周期才得以执行，每轮 5 条指令竟然耗时 $2 + 1 + 3 + 2 + 1 = 9$ 个周期！

---

### Slide 091 · 问题诊断：单发射导致吞吐量受限！

![Slide 091：诊断单发射 OoO 失效原因——一次只能执行 1 条指令导致吞吐量受限](/assets/slides/02_ilp/slide-091.jpg)

**案例：乱序执行多项式求值流水线图**

- **等一下……这既没有实现乱序，甚至连简单流水线都没跑过！**
- **问**：到底哪里出了问题？
- **答**：**我们受到了吞吐量限制（throughput-limited）：同一时刻只能执行 1 条指令**。
  - 若处理器宽度只有 1，即使拥有完美的乱序缓冲区，也绝对不可能让 $\text{IPC}$ 突破 1。

---

## 五、超标量乱序执行与结构冒险（Slides 092–107）

### Slide 092 · 高层超标量乱序（Superscalar OoO）微架构

![Slide 092：超标量 OoO 微架构——2 路取指译码、3 路并行乱序执行、2 路顺序提交](/assets/slides/02_ilp/slide-092.jpg)

**高层超标量乱序微架构（High-level Superscalar OoO microarchitecture）**

- **必须增加流水线宽度（pipeline width），才能使 $\text{IPC} > 1$**。
- 框图在上一节 OoO 微架构的基础上将各阶段横向加宽：
  - **顺序前端（In-order）**：2 路并行的 **Fetch** 与 **Decode**，每周期最多取指译码 2 条指令送入指令缓冲区；
  - **乱序核心（Out-of-order）**：3 个并行的 **Execute** 单元与指令缓冲区双向相连，每周期可同时执行多达 3 条就绪指令；
  - **顺序后端（In-order）**：2 路并行的 **Commit**，每周期最多按程序顺序提交 2 条已完成指令。

---

### Slide 093 · 关注执行阶段，而非取指与提交

![Slide 093：超标量 OoO 的设计哲学——前端与提交过度配置，重点关注执行与分支预测失误例外](/assets/slides/02_ilp/slide-093.jpg)

**聚焦执行阶段，而非取指与提交（Focus on Execution, not Fetch & Commit）**

- 乱序执行设计的目标是：**让性能只受限于数据流执行本身**。
- 取指（Fetch）与提交（Commit）阶段通常会进行**过度配置**（over-provisioned），使其（在通常情况下）不会成为性能瓶颈：
  - $\rightarrow$ 程序员（通常）可以忽略取指与提交阶段的限制。
- **重要警示（Big Caveat）**：具有**本质上不可预测控制流**的程序，往往会受限于取指停顿（即分支预测错误）：
  - 例如：基于随机数据进行条件分支判断的代码。

---

### Slide 094 · 超标量 OoO 推演（步 1）：周期 1 双路取指译码

![Slide 094：超标量 OoO 步 1——周期 1 同时 Fetch & Decode 第 1 轮 ldr 与 cmp](/assets/slides/02_ilp/slide-094.jpg)

**案例：超标量乱序多项式求值（Example: Superscalar OoO polynomial evaluation）**

- 左侧为 2 路取指译码、3 路执行、2 路提交的超标量 OoO 时序图；右侧为两轮循环的 ARM 汇编代码。
- **周期 1**：顺序前端同时对第 1 轮的 `ldr` 与 `cmp` 完成 **Fetch & Decode**。

---

### Slide 095 · 超标量 OoO 推演（步 2）：前 5 周期前端装填两轮循环

![Slide 095：超标量 OoO 步 2——前 5 个周期以 2 指令/周期的速率连续装填 10 条指令](/assets/slides/02_ilp/slide-095.jpg)

**案例：超标量乱序多项式求值**

- 前端持续以每周期 2 条指令的速率按程序顺序取指译码：
  - 周期 1：第 1 轮 `ldr`、`cmp`；
  - 周期 2：第 1 轮 `mla`、`mul`；
  - 周期 3：第 1 轮 `bne`、第 2 轮 `ldr`；
  - 周期 4：第 2 轮 `cmp`、`mla`；
  - 周期 5：第 2 轮 `mul`、`bne`。

---

### Slide 096 · 超标量 OoO 推演（步 3）：第 1 轮 `ldr` 开始执行

![Slide 096：超标量 OoO 步 3——第 1 轮 ldr 于周期 2–3 进入 Execute 第 1 通道](/assets/slides/02_ilp/slide-096.jpg)

**案例：超标量乱序多项式求值**

- 第 1 轮 `ldr` 在周期 1 译码完成且操作数就绪，随即于**周期 2–3**在 Execute 第 1 行开始执行。右侧汇编红箭头标出第 1 轮内部的 3 条数据依赖。

---

### Slide 097 · 超标量 OoO 推演（步 4）：第 1 轮 `mul` 提前乱序并行执行

![Slide 097：超标量 OoO 步 4——第 1 轮 mul 译码后立即于周期 3–4 乱序发射，抢在 mla 之前](/assets/slides/02_ilp/slide-097.jpg)

**案例：超标量乱序多项式求值**

- 第 1 轮 `mul` 在周期 2 译码完成；虽然它在程序顺序上排在 `cmp` 和 `mla` 之后，但其操作数已完全就绪，因此**立刻在周期 3–4 于 Execute 第 3 行乱序启动执行**，与第 1 轮 `ldr` 的后半段重叠！

---

### Slide 098 · 超标量 OoO 推演（步 5）：第 1 轮 `cmp` 与 `mla` 并行启动

![Slide 098：超标量 OoO 步 5——ldr 完成后，周期 4 同时发射第 1 轮 cmp 与 mla](/assets/slides/02_ilp/slide-098.jpg)

**案例：超标量乱序多项式求值**

- 第 1 轮 `ldr` 于周期 3 执行结束后，通过前递同时唤醒第 1 轮 `cmp`（周期 4，Execute 第 1 行）与第 1 轮 `mla`（周期 4–6，Execute 第 2 行）——此时周期 4 中 **`cmp`、`mla`、`mul` 三条指令正在 3 个执行单元上同时运转**！

---

### Slide 099 · 超标量 OoO 推演（步 6）：第 1 轮 `bne` 与第 2 轮 `ldr` 并行

![Slide 099：超标量 OoO 步 6——周期 5 同时发射第 1 轮 bne 与第 2 轮 ldr](/assets/slides/02_ilp/slide-099.jpg)

**案例：超标量乱序多项式求值**

- 右侧汇编补充橙黄色跨迭代依赖箭头；时序图中：
  - 第 1 轮 `cmp` 结束后，第 1 轮 `bne` 于**周期 5**执行；
  - 与此同时，第 2 轮 `ldr`（周期 3 译码完成，所需 `r3` 已由第 1 轮 `ldr` 产出）在**周期 5–6**于 Execute 第 3 行启动——**跨迭代乱序重叠执行**就此展开！

---

### Slide 100 · 超标量 OoO 推演（步 7）：第 2 轮全部指令乱序发射

![Slide 100：超标量 OoO 步 7——第 2 轮 mul、mla、cmp、bne 紧贴依赖无缝调度](/assets/slides/02_ilp/slide-100.jpg)

**案例：超标量乱序多项式求值**

- 继续沿依赖边紧密调度第 2 轮剩余指令：
  - 第 2 轮 `mul`（周期 5 译码、依赖第 1 轮 `mul` 的 `r4`）于**周期 6–7**在 Execute 第 1 行执行；
  - 第 2 轮 `cmp`（周期 7）与 `bne`（周期 8）紧随第 2 轮 `ldr` 之后在 Execute 第 3 行执行；
  - 第 2 轮 `mla` 紧贴第 1 轮 `mla`（周期 6 结束）之后，于**周期 7–9**在 Execute 第 2 行无缝衔接！

---

### Slide 101 · 超标量 OoO 推演（步 8）：严格按序提交（Commit）

![Slide 101：超标量 OoO 步 8——Commit 阶段以最高 2 指令/周期严格按程序顺序退休](/assets/slides/02_ilp/slide-101.jpg)

**案例：超标量乱序多项式求值**

- 底部 **Commit** 行展示 2 路按序提交过程：
  - 周期 4：`ldr`（第 1 轮）提交；
  - 周期 5：`cmp`（第 1 轮）提交；
  - 周期 6：空等（尽管第 1 轮 `mul` 和 `bne` 早就执行完毕，但必须等待前面的 `mla` 在周期 6 执行完！）；
  - 周期 7：第 1 轮 `mla` 与 `mul` 同时成对按序提交；
  - 周期 8：第 1 轮 `bne` 与第 2 轮 `ldr` 同时提交；
  - 周期 9：第 2 轮 `cmp` 提交；
  - 周期 10：第 2 轮 `mla` 与 `mul` 同时提交；
  - 周期 11：第 2 轮 `bne` 提交。

---

### Slide 102 · 核心观察：两端按序、中间乱序

![Slide 102：轨迹折线清晰揭示前端与提交严格自左向右按序，而执行阶段彻底乱序交错](/assets/slides/02_ilp/slide-102.jpg)

**案例：超标量乱序多项式求值**

- 图中用三条黑色折线分别串联起指令流在三个阶段的先后轨迹，右侧列出核心观察（Observe）：
  - **前端（Front-end）与提交（Commit）严格按程序顺序推进（即单调自左向右）**；
  - **执行（Execute）阶段则彻底乱序**（黑色折线在时间轴上反复折返穿插）。

---

### Slide 103 · 超标量 OoO 稳态性能：每 3 周期完成一轮迭代！

![Slide 103：多轮展开的稳态超标量 OoO 时序图——达到 3 周期/轮迭代的延迟下界](/assets/slides/02_ilp/slide-103.jpg)

**案例：超标量乱序多项式求值**

- 将时序图向后展开至第 5–6 轮迭代（粉红、橙黄、浅黄、浅绿、青绿、蓝、紫），Execute 第 2 行中的 `mla` 链完全连续无缝衔接，Commit 阶段每 3 个周期就稳定提交一轮完整的 5 条循环指令（图中三条红色箭头指向第 1、第 2、第 3 轮的 `bne` 提交位置，间隔恰好为 3 周期）。
- 右下角红字欢呼：**每 3 个周期完成一轮循环迭代！（One loop iteration / 3 cycles!）**——成功追平理想数据流延迟下界！

---

### Slide 104 · 结构冒险：其他吞吐量限制因素

![Slide 104：执行单元专业化分工引发的结构冒险（Structural Hazards）](/assets/slides/02_ilp/slide-104.jpg)

**结构冒险：其他吞吐量限制（Structural hazards: Other throughput limitations）**

- 处理器内部的执行单元往往是**专用化**（specialized）的：
  - **浮点单元**（Floating-point：加法 / 乘法）；
  - **整数单元**（Integer：加法 / 乘法 / 比较）；
  - **访存单元**（Memory：加载 load / 存储 store）。
- 处理器设计者必须权衡究竟集成哪些类型的执行单元，以及每种配备多少个。
- **结构冒险**（Structural hazard）：指令所需的数据已经全部就绪，但**因为没有可用的对应硬件执行单元而无法发射执行**。

---

### Slide 105 · 案例：结构冒险如何严重限制性能

![Slide 105：专用执行单元（1 Mem、1 Int、1 Mult）下的时序图——退化至每 5 周期一轮迭代](/assets/slides/02_ilp/slide-105.jpg)

**案例：结构冒险会严重限制性能（Example: Structural hazards can severely limit performance）**

- 假设 3 个执行通道不再是通用执行单元，而是专用的 1 个 **Mem Execute**（执行 `ldr`）、1 个 **Int Execute**（执行 `cmp`、`bne`）和 1 个 **Mult Execute**（同时承担 `mla` 与 `mul`）：
  - 虽然 `mla`（3 周期）与 `mul`（2 周期）彼此数据独立，但它们现在必须**争抢同一个乘法器（Mult Execute）**！
  - 结果在 Mult Execute 行中，每轮的 `mla`（3 周期）与 `mul`（2 周期）被迫串行交替执行，彻底拉慢了整条流水线。
- 红色箭头指向连续两轮 `bne` 的提交时刻，间隔拉长至 5 个周期；右下角红字标注：**每 5 个周期才完成一轮循环迭代！（One loop iteration / 5 cycles ☹）**

---

### Slide 106 · 吞吐量下界（Throughput Bound）

![Slide 106：吞吐量下界的计算要素与公式](/assets/slides/02_ilp/slide-106.jpg)

**吞吐量下界（Throughput Bound）**

- **构成要素（Ingredients）**：
  - 程序需要执行的（各类）操作数量；
  - 处理器中（各类）“**执行端口**”（execution ports）/“**功能单元**”（functional units）的数量及其发射速率（issue rate）。
- **计算公式**：

$$\text{吞吐量下界（Throughput bound）} = \frac{\text{操作数量（ops）}}{\text{发射速率（issue rate）}}$$

- 示例：在仅有 1 个非流水化乘法器的上一页案例中，每轮需执行 `1 mla + 1 mul`，合计占用 $3 + 2 = 5$ 个周期——即每 5 周期至多完成 1 轮迭代（讲义记作 `(1 mla + 1 mul) / (2 + 3 cycles)`）。
- 同样，真实 CPU 的实际表现也未必能精确达到这一理论下界。

---

### Slide 107 · 软件视角的启示（二）：乱序执行与性能分析模型

![Slide 107：软件启示——OoO 提升性能可移植性，可用吞吐量下界与延迟下界中较慢者估算程序性能](/assets/slides/02_ilp/slide-107.jpg)

**软件启示（Software Takeaway）**

- **乱序执行（OoO）对“好代码”的敏感度大大降低**：
  - 带来更好的**性能可移植性**（performance portability）；
  - 当然，编译器优化依然重要，但关键程度远低于顺序处理器。
- **乱序执行让性能分析变得简单得多**：
  - **吞吐量下界**（Throughput bound）：受限于各类执行端口的可用性；
  - **延迟下界**（Latency bound）：受限于“关键路径”的延迟；
  - **两者之中较慢的那一个，往往就能很好地近似估算出程序的实际性能**。

---

## 六、ILP 的扩展瓶颈与迈向多核时代（Slides 108–112）

### Slide 108 · 章节过渡：指令级并行的扩展性

![Slide 108：章节标题——指令级并行的扩展性（Scaling Instruction-Level Parallelism）](/assets/slides/02_ilp/slide-108.jpg)

**扩展指令级并行（Scaling Instruction-Level Parallelism）**

---

### Slide 109 · 首尾呼应：ILP 与流水线为何触顶？

![Slide 109：再次回顾 Intel CPU 演进趋势图，准备从微架构根源作答](/assets/slides/02_ilp/slide-109.jpg)

**回顾上一讲内容：ILP 与流水线已趋于枯竭……原因何在？**

- 幻灯片再次呈现 1970–2010 年 Intel CPU 趋势图（与 Slide 004 相同），在学习完流水线、前递、投机与超标量乱序微架构之后，我们终于具备了从底层硬件机理彻底回答这一历史转折点的知识基础。

---

### Slide 110 · 超标量调度极其复杂且难以扩展

![Slide 110：超标量发射宽度 W 带来 O(W²) 复杂度的寄存器两两依赖比对](/assets/slides/02_ilp/slide-110.jpg)

**超标量调度复杂且难以扩展（Superscalar scheduling is complex & hard to scale）**

- **问**：何时可以安全地同时发射两条指令？
- **答**：**当它们彼此独立时**。
  - 硬件必须**两两比较所有输入寄存器与输出寄存器**（Must compare **all pairs** of input and output registers）。
- **可扩展性**：比较次数复杂度为 $O(W^2)$，其中 $W$ 为处理器的“**发射宽度**”（issue width）。
  - **很不理想！（Not great!）**

---

### Slide 111 · 指令级并行的多重物理与程序极限

![Slide 111：ILP 的三大局限——程序固有 ILP 有限、流水线深度与功耗墙、动态调度开销庞大](/assets/slides/02_ilp/slide-111.jpg)

**指令级并行的局限性（Limitations of ILP）**

- **程序本身蕴含的 ILP 是有限的**：
  - 即使拥有完美的调度能力，超过 8 路宽度（$> 8\text{-wide}$）的发射也几乎无法带来更多收益；
  - 4 路超标量 $\times$ 20 级流水线 $= 80$ 条在途（in-flight）指令；
  - 高性能乱序处理器需要缓存多达**数百条**在途指令。
- **流水线的深度存在上限**：
  - 分支预测错误的冲刷惩罚随深度不断扩大；
  - 时钟频率（GHz）受到功耗墙（Power）的刚性制约。
- **动态调度的硬件开销极其显著**：
  - 乱序调度电路在面积与能耗上都极为昂贵。

---

### Slide 112 · ILP 的极限 $\rightarrow$ 迈向多核时代

![Slide 112：从 ILP 局限走向多核架构——硬件效率与并行编程难度的权衡](/assets/slides/02_ilp/slide-112.jpg)

**ILP 的局限性 $\rightarrow$ 多核（Limitations of ILP $\rightarrow$ Multicore）**

- ILP 确实行之有效！……但它过于复杂且难以继续扩展。
- 从硬件角度来看，**多核（Multicore）的效率要高得多**，但是……
  - **编写并行软件非常困难！（Parallel software is hard!）**
- 产业界尽可能长地抵制了向多核的转型。
- 当多核时代最终不可避免地到来时，单核 CPU 微架构得以适当简化 $\rightarrow$ 腾出硅片与功耗预算集成**更多核心**。
- 至今，许多程序（以及程序员）仍然难以高效利用多核处理器——而这正是 15-418/618 这门课程致力于解决的核心命题。
