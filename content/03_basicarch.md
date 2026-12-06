本讲系统剖析现代多核处理器与 GPU 体系结构的底层工作机制，围绕**并行执行**与**访存挑战**两大主线展开四个核心概念：多核线程级并行、SIMD 向量化执行、基于硬件多线程的访存延迟隐藏，以及制约现代高吞吐芯片的访存带宽瓶颈。下文严格按照 CMU 15-418/618 Fall 2026 第 3 讲原版全部 81 页幻灯片逐页呈现并对照精译。

---

## 一、课程导览与体系结构主线（Slides 01–02）

### Slide 01 · 现代多核处理器
![Slide 01：现代多核处理器封面页](/assets/slides/03_basicarch/slide-01.jpg)

- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418 / 15-618，2026 年秋季学期（Fall 2026）
- **第 3 讲主题**：**现代多核处理器**（A Modern Multi-Core Processor）
- **副标题**：并行的多种形态，以及对延迟与带宽的深入理解（Forms of parallelism + understanding latency and bandwidth）

### Slide 02 · 本讲内容概览
![Slide 02：本讲四个核心计算机体系结构概念](/assets/slides/03_basicarch/slide-02.jpg)

- **今日主题**：今天我们将讨论计算机体系结构（computer architecture）。
- **关于现代计算机工作原理的四个核心概念**：
  - 其中**两个概念**关乎**并行执行**（parallel execution）；
  - 另外**两个概念**关乎**访问内存的挑战**（challenges of accessing memory）。
- **理解这些体系结构基础将帮助你**：
  - 理解并优化并行程序的性能；
  - 建立直觉，判断哪些类型的工作负载（workloads）能够从高速并行机器中获益。

---

## 二、第一部分：并行执行——单核标量与超标量基础（Slides 03–12）

### Slide 03 · 第一部分：并行执行
![Slide 03：第一部分并行执行章节扉页](/assets/slides/03_basicarch/slide-03.jpg)

本节正式进入**第一部分：并行执行**（Part 1: parallel execution）。我们将从一个具体的串行 C 程序出发，先观察它在极简标量处理器与超标量处理器上的运行方式，再逐步演化出多核与 SIMD 两种现代并行硬件范式。

### Slide 04 · 示例程序：`sinx` 泰勒展开
![Slide 04：逐元素计算正弦值的示例程序 sinx](/assets/slides/03_basicarch/slide-04.jpg)

本讲以如下 C 语言函数 `sinx` 作为贯穿全讲的示例程序：

```c
void sinx(int N, int terms, float* x, float* result)
{
    for (int i = 0; i < N; i++)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++)
        {
            value += sign * numer / denom;
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **程序功能**：对包含 $N$ 个浮点数的数组中的每一个元素，利用泰勒级数展开计算 $\sin(x)$：

$$\sin(x) = x - \frac{x^3}{3!} + \frac{x^5}{5!} - \frac{x^7}{7!} + \cdots$$

其中 `terms` 控制累加的级数项数，外层循环遍历每个输入元素 `x[i]`，并将计算结果写入输出数组 `result[i]`。

### Slide 05 · 编译示例程序
![Slide 05：将 sinx 循环体编译为单元素标量汇编指令序列](/assets/slides/03_basicarch/slide-05.jpg)

左侧用红框标出了外层 `for` 循环内部针对单个数组元素的全部计算代码；右侧展示了将该循环体编译后得到的标量汇编指令序列：

```asm
ld   r0, addr[r1]
mul  r1, r0, r0
mul  r1, r1, r0
...
...
...
...
...
...
st   addr[r2], r0
```

- **图示解读**：输入元素 `x[i]` 经由向下的箭头流入该指令序列，首先由 `ld r0, addr[r1]` 从内存载入寄存器 `r0`，随后依次执行乘法（`mul r1, r0, r0` 计算 $x^2$，`mul r1, r1, r0` 计算 $x^3$）及后续泰勒级数算术运算，最后通过 `st addr[r2], r0` 将计算结果写回输出元素 `result[i]`。

### Slide 06 · 执行程序：极简处理器微架构模型
![Slide 06：极简单核处理器的三大组成部件与指令流映射](/assets/slides/03_basicarch/slide-06.jpg)

左侧给出了一个高度抽象的极简单核处理器微架构模型，包含三大核心模块：

1. **取指/译码单元**（Fetch/Decode，橙色框）：从内存中读取指令并解析操作类型与操作数；
2. **算术逻辑单元**（ALU / Execute，黄色框）：执行实际算术与逻辑运算的功能部件；
3. **执行上下文**（Execution Context，蓝灰色框）：保存当前执行线程的架构状态，包括程序计数器（PC）以及若干组寄存器（图中以两列蓝色网格条表示寄存器文件）。

右侧为等待在该核心上顺序执行的单元素标量指令序列（输入 `x[i]`，输出 `result[i]`）。

### Slide 07 · 逐步执行（第 1 步）：加载输入元素
![Slide 07：PC 指向第一条加载指令从内存载入输入元素](/assets/slides/03_basicarch/slide-07.jpg)

- **核心假设**：这颗非常简单的处理器**每个时钟周期执行一条指令**（My very simple processor: executes one instruction per clock）。
- **执行状态图示**：橙色三角形标记的程序计数器 **PC** 指向第一条指令 `ld r0, addr[r1]`（整行高亮为橙色），处理器从内存读取 `x[i]` 并载入寄存器 `r0`。

### Slide 08 · 逐步执行（第 2 步）：计算 $x^2$
![Slide 08：PC 推进至第二条乘法指令计算平方](/assets/slides/03_basicarch/slide-08.jpg)

- **核心假设**：这颗非常简单的处理器每个时钟周期执行一条指令。
- **执行状态图示**：进入下一个时钟周期，程序计数器 **PC** 顺序下移至第二条指令 `mul r1, r0, r0`（高亮为橙色），由 ALU 执行乘法计算 $x^2$ 并将结果存入寄存器 `r1`。

### Slide 09 · 逐步执行（第 3 步）：计算 $x^3$
![Slide 09：PC 推进至第三条乘法指令计算立方](/assets/slides/03_basicarch/slide-09.jpg)

- **核心假设**：这颗非常简单的处理器每个时钟周期执行一条指令。
- **执行状态图示**：再下一个时钟周期，程序计数器 **PC** 继续顺序下移至第三条指令 `mul r1, r1, r0`（高亮为橙色），将上一步得到的 `r1`（即 $x^2$）与 `r0`（即 $x$）相乘得到 $x^3$，随后按此节奏逐条推进，直至 `st addr[r2], r0` 将最终结果写回 `result[i]`。

### Slide 10 · 超标量处理器与指令级并行（ILP）
![Slide 10：双发射超标量处理器结构与相邻指令间的数据依赖链](/assets/slides/03_basicarch/slide-10.jpg)

- **回顾上一讲**：**指令级并行**（Instruction-Level Parallelism, ILP）。
- **超标量处理器**（Superscalar processor）：在单个执行上下文（Execution Context）之上配备两套取指/译码前端（`Fetch/Decode 1`、`Fetch/Decode 2`）与两个执行单元（`Exec 1`、`Exec 2`），试图**在可能的情况下每个时钟周期译码并执行两条指令**（Decode and execute two instructions per clock, if possible）。
- **图示依赖分析与关键结论**：
  - 右侧红圈标出了前三条指令，并用紫色箭头清晰标示了相邻指令间的真数据依赖链：第一条指令 `ld r0, addr[r1]` 写入的 `r0` 是第二条指令 `mul r1, r0, r0` 的源操作数；第二条指令写入的 `r1` 又是第三条指令 `mul r1, r1, r0` 的源操作数。
  - **注意**：**程序的这一区域不存在任何 ILP**（Note: No ILP exists in this region of the program）。因此即便硬件提供了双发射通路，在此处也无法同时执行两条指令。

### Slide 11 · 旁注：Intel Pentium 4 微架构框图
![Slide 11：Intel Pentium 4 处理器微架构模块框图与功能部件彩色映射](/assets/slides/03_basicarch/slide-11.jpg)

本页以经典的 **Intel Pentium 4** 处理器微架构框图作为真实硬件对照，展示复杂单核微架构中的各模块如何对应到前文简化模型（图中彩色粗框与简化模型颜色一一对应）：

- **橙色粗框——指令译码器**（Instruction Decoder）：包含两个简单指令译码器（Simple Instruction Decoder）与一个复杂指令译码器（Complex Instruction Decoder），对应简化模型中的 **Fetch/Decode**；
- **蓝色粗框——退役寄存器文件**（Retirement Register File, Intel Arch. Registers）：对应简化模型中的 **Execution Context**；
- **黄色粗框——执行单元**（Execution Unit）：框选浮点单元（Floating-Point Unit, FPU）、两个整数单元（Integer Unit）以及访存接口单元（Memory Interface Unit），其左侧紧邻 SIMD 浮点单元（SIMD FP Unit, FPU），对应简化模型中的 **ALU (Execute)**；
- **黑色粗框——复杂控制与推测逻辑**：包括**分支目标缓冲区**（Branch Target Buffer）以及**退役单元与重排序缓冲区**（Retirement Unit / Reorder Buffer, Instruction Pool）；
- **其余外围支撑模块**：外部系统总线（System Bus External）、L2 缓存（L2 Cache）与缓存总线（Cache Bus）、总线接口单元（Bus Interface Unit）、取指单元（Instruction Fetch Unit）与 L1 指令缓存（Instruction Cache L1）、下一条指令指针单元（Next IP Unit）、微码指令定序器（Microcode Instruction Sequencer）、寄存器别名表（Register Alias Table）、保留站（Reservation Station）、L1 数据缓存单元（Data Cache Unit L1）、访存重排序缓冲区（Memory Reorder Buffer）以及内部数据结果总线（Internal Data-Results Buses）。
- **图片来源**：`http://ixbtlabs.com/articles/pentium4/index.html`

由此可见，在复杂单核处理器中，真正承担算术运算的执行单元仅占芯片的一小部分，绝大部分硅片复杂度都消耗在了围绕单条指令流构建的乱序调度、推测执行与缓存结构上。

### Slide 12 · 多核时代之前的处理器设计哲学
![Slide 12：多核时代之前单核芯片晶体管预算的分配方式](/assets/slides/03_basicarch/slide-12.jpg)

- **设计焦点**：芯片上绝大多数晶体管都投入到了辅助加速单条指令流的各类复杂操作中（图顶副标：Majority of chip transistors used to perform operations）。
- **图示剖析**：左侧依然只有单一的 `Fetch/Decode`、`ALU (Execute)` 与 `Execution Context`，而右侧占据绝大部分芯片面积的是四大单核加速部件：
  1. **大容量数据缓存**（Data cache — a big one）；
  2. **乱序执行控制逻辑**（Out-of-order control logic）；
  3. **精密的分支预测器**（Fancy branch predictor）；
  4. **硬件内存预取器**（Memory pre-fetcher）。
- **历史演进路径**：
  - 更多晶体管 = 更大的缓存、更聪明的乱序控制逻辑、更聪明的分支预测器等；
  - （此外，半导体工艺微缩还带来：更多晶体管 $\to$ 更小的晶体管 $\to$ 更高的时钟频率）。

---

## 三、核心思想一：多核处理与线程级并行（Slides 13–23）

### Slide 13 · 多核时代的处理器：核心思想一
![Slide 13：核心思想一将新增晶体管用于增加处理器核心数](/assets/slides/03_basicarch/slide-13.jpg)

进入**多核时代**（multi-core era）后，处理器芯片的晶体管分配发生了根本性范式转移。图中移除了右侧庞大的单核加速逻辑，引出本讲第一个核心架构思想：

- **核心思想 1**（Idea #1）：
  - **利用不断增长的晶体管数量，在处理器芯片上增加更多核心**（Use increasing transistor count to add more cores to the processor）；
  - **而不是继续消耗晶体管去堆砌更复杂的单指令流加速逻辑**（例如更激进的乱序执行与推测执行机制，Rather than use transistors to increase sophistication of processor logic that accelerates a single instruction stream, e.g., out-of-order and speculative operations）。

### Slide 14 · 双核处理器：并行计算两个元素
![Slide 14：双核处理器各自独立计算两个数组元素](/assets/slides/03_basicarch/slide-14.jpg)

图示在芯片上并排布置了两个更简洁的处理器核心，每个核心拥有各自独立的 `Fetch/Decode`、`ALU (Execute)` 和 `Execution Context`：

- 左侧核心独立运行一条指令流，加载 `x[i]` 并计算写回 `result[i]`；
- 右侧核心同时独立运行另一条指令流，加载 `x[j]` 并计算写回 `result[j]`。
- **核心权衡与加速潜力**：
  - **更简单的核心**：每个简化核心在执行单条指令流时，速度会慢于原先那颗“豪华复杂”的单核（例如只有原速度的 $0.75$ 倍）；
  - **双核聚合算力**：但由于现在芯片上有两个核心，总吞吐潜能可达 $2 \times 0.75 = 1.5$ 倍——**具备获得显著加速比的潜力**（potential for speedup!）。

### Slide 15 · 现实困境：原有串行程序未表达任何并行性
![Slide 15：未改写的串行 sinx 程序在简化双核处理器上反而变慢](/assets/slides/03_basicarch/slide-15.jpg)

左侧再次展示了未作任何改写的串行 C 函数 `sinx`：

```c
void sinx(int N, int terms, float* x, float* result)
{
    for (int i = 0; i < N; i++)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++)
        {
            value += sign * numer / denom;
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **性能反退的陷阱**：
  - 这段程序直接用 `gcc` 编译后，只会作为**单个线程**运行在其中一颗处理器核心上，另一颗核心全程闲置；
  - 如果每个简化核心的速度只有原先复杂单核的 $0.75\times$，那么我们的程序最终获得的“加速比”仅为 $0.75$——**也就是说，程序反而变慢了**（i.e. it is slower）。

### Slide 16 · 使用 `pthreads` 显式表达线程级并行
![Slide 16：使用 POSIX 线程 API 将数组一分为二在双核上并行计算](/assets/slides/03_basicarch/slide-16.jpg)

为了把双核硬件的算力转化为实际加速，软件必须显式创建多线程。左侧保留核心计算函数 `sinx`，右侧通过 POSIX 线程库（`pthreads`）将长度为 $N$ 的数组拆分为前半段与后半段，由子线程与主线程并行处理：

```c
void sinx(int N, int terms, float* x, float* result)
{
    for (int i = 0; i < N; i++)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++)
        {
            value += sign * numer / denom
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

```c
typedef struct {
    int N;
    int terms;
    float* x;
    float* result;
} my_args;

void parallel_sinx(int N, int terms, float* x, float* result)
{
    pthread_t thread_id;
    my_args args;
    args.N = N / 2;
    args.terms = terms;
    args.x = x;
    args.result = result;

    pthread_create(&thread_id, NULL, my_thread_start, &args); // 启动工作线程
    sinx(N - args.N, terms, x + args.N, result + args.N);     // 主线程执行后半段
    pthread_join(thread_id, NULL);                            // 等待工作线程结束
}

void my_thread_start(void* thread_arg)
{
    my_args* thread_args = (my_args*)thread_arg;
    sinx(args->N, args->terms, args->x, args->result);        // 工作线程执行前半段
}
```

> 注：原幻灯片代码为教学示意伪码，`sinx` 内循环首行省略了分号，且 `my_thread_start` 中将形参指针 `thread_args` 笔误写作了 `args`（实际 C 代码应使用 `thread_args->N` 等，函数签名返回 `void*`）。

### Slide 17 · 数据并行语言表达：`forall`
![Slide 17：在假想数据并行语言中使用 forall 声明循环迭代相互独立](/assets/slides/03_basicarch/slide-17.jpg)

为了避免手动编写繁琐的线程切分与同步样板代码，本页引入了一种**假想的数据并行语言**（in our fictitious data-parallel language），使用 `forall` 关键字直接声明循环迭代彼此独立：

```c
void sinx(int N, int terms, float* x, float* result)
{
    // 声明各次循环迭代彼此独立
    forall (int i from 0 to N-1)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++)
        {
            value += sign * numer / denom;
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **核心语义**：程序员明确向系统声明**循环的每一次迭代都是相互独立的**（Loop iterations declared by the programmer to be independent）。
- **编译器自动并行化**：有了这一高层信息，你可以自然地设想编译器能够自动生成适配多核硬件的并行多线程代码（With this information, you could imagine how a compiler might automatically generate parallel threaded code）。

### Slide 18 · 四核处理器：并行计算四个元素
![Slide 18：四核处理器同时运行四条独立指令流并行计算四个元素](/assets/slides/03_basicarch/slide-18.jpg)

将双核扩展为 **2×2 布局的四核处理器**（Four cores）：

- 右侧芯片包含 4 个独立核心，每个核心各自配备一套完整的 `Fetch/Decode`、`ALU (Execute)` 和 `Execution Context`；
- 左侧对应 4 条并行的输入 $\to$ 指令流 $\to$ 输出数据通路，同一时刻并行计算 4 个数组元素。

### Slide 19 · 十六核处理器：并行计算十六个元素
![Slide 19：十六核处理器以 4x4 阵列同时运行十六条指令流](/assets/slides/03_basicarch/slide-19.jpg)

继续扩展至 **4×4 布局的十六核处理器**（Sixteen cores）：

- **图示底注**：**十六个核心，十六条同时执行的指令流**（Sixteen cores, sixteen simultaneous instruction streams）；
- 左侧 4×4 阵列表示 16 个元素同时经由 16 条独立指令流完成从输入到输出的并行计算；右侧对应 16 个完整核心，每个核心都可独立取指、译码并运行属于自己的指令流。

### Slide 20 · 真实芯片案例：Intel Arrow Lake（2025）
![Slide 20：Intel Arrow Lake 处理器裸片布局图展示性能核与能效核集群](/assets/slides/03_basicarch/slide-20.jpg)

- **幻灯片标注规格**：**20 个 CPU 核心**（8 个性能核 + 12 个能效核，20 CPU cores: 8 performance + 12 efficiency）。
- **裸片布局解析**：
  - 芯片上下两排分布着 **8 颗 Lion Cove 性能核**（P-core #1 至 #8，蓝色区域），单核硅片面积大、面向高单线程性能；
  - 其间穿插排布着多组 **Skymont 能效核集群**（E-core cluster，绿色区域；左上角集群进一步标出了 4 颗 Skymont 小核及其共享的 1 MB + 1.5 MB + 1.5 MB = 4 MB L2 缓存，整个 4 核能效集群所占面积大致仅与 1 颗性能核相当；完整裸片照片共含 4 组集群，20 核 SKU 启用其中 3 组即 12 颗能效核）；
  - 芯片中轴线上是一条贯穿左右的 **Ring Agent + L3 缓存标签**（Ring Agent + L3 Cache Tags）环形互联总线，上下两侧整齐排列着 12 块紫色 **2×1.5 MB L3 缓存**切片（合计 36 MB L3），底缘可见 `PCI-Express 5.0` 接口区域。

### Slide 21 · 笔记本芯片案例：Apple M4（2024）
![Slide 21：Apple M4 芯片裸片标注图集成异构 CPU 核心与 GPU 核心](/assets/slides/03_basicarch/slide-21.jpg)

- **核心规格**：
  - **10 个 CPU 核心**（4 个性能核 + 6 个能效核，4 performance + 6 efficiency）；
  - **10 个 GPU 核心**（10 GPU Cores）。
- **裸片模块标注解析**：
  - 上方大片蓝色区域为 **10 颗 GPU 核心**（`GPU1` 至 `GPU10`）及中央的 `GPU MISC` 控制逻辑；
  - 左侧红色区域为 **4 颗性能核**（`CPU Perf1` 至 `CPU Perf4`），上下两对核心之间夹着共享的 `Perf CPU cache` 与 `AMX` 矩阵加速单元；
  - 中下方紧凑排布的红色小块为 **6 颗能效核**（`eco1` 至 `eco6`，总标为 `CPU Eff.`），紧邻 `Eco CPU cache` 与 `AMX`；
  - 中上部黄色区域为系统级缓存（`SLC cache`），右侧深蓝色块分别为媒体引擎（`Media Engines`）和显示引擎（`Display Engine`），底部为 `Thunderbolt x4` 及其他 `I/O` 接口。

### Slide 22 · 数据中心 GPU 案例：NVIDIA B200（2025）
![Slide 22：NVIDIA B200 Blackwell 双裸片架构框图与高带宽互联标注](/assets/slides/03_basicarch/slide-22.jpg)

- **幻灯片主标规格**：**144 个流多处理器**（144 streaming multiprocessors, SMs），共计 **18,944 个 CUDA 核心**（原题写作 18944 "CUDA cores"）。
- **Blackwell 双裸片架构图关键标注**：
  - **双裸片超高带宽互联**：左右两颗对称裸片通过中缝的 **NV-HBI**（High Bandwidth Interface）以 **10 TB/s** 的 Die-to-Die 带宽融合为单一统一 GPU；
  - **海量并行计算集群**：每颗裸片含 4 个图形处理集群（`GRAPHICS PROCESSOR CLUSTER, GPC`），整卡共计 8 个 GPC（满血构型标注为 160 SMs per GPU: 640 Tensor Cores*，稠密 NVFP4 算力达 15 PetaFLOPS），由中央的 `GIGATHREAD ENGINE WITH MIG CONTROL` 负责大规模线程块调度与多实例隔离，两侧附带 `NVDEC` 视频解码单元；
  - **高带宽存储与高速外部互联**：上下边缘布置 8 组 `HBM CTRL`（支持高达 **288 GB HBM3E** 内存，12 层堆叠，带宽最高达 **8 TB/s**），芯片内部分布大容量 `L2 CACHE`；左侧提供 **NVLink v5**（1,800 GB/s 至 NVLink Switch）与 **x16 PCIe Gen 6**（256 GB/s CPU 主机接口），右侧提供 **NVLink-C2C**（900 GB/s 一致性 CPU-GPU 互联），左下角标注支持机密计算（Confidential Computing, TEE-I/O Capable）。

### Slide 23 · 大规模 GPU 内部流多处理器阵列透视
![Slide 23：144 个流多处理器 SM 规则排列的 GPU 内部逻辑阵列示意图](/assets/slides/03_basicarch/slide-23.jpg)

- **标题与核心规模**：NVIDIA B200 GPU（2025）——144 个流多处理器（SMs），18,944 个 CUDA 核心。
- **图示细节说明**：本页引用了一张高度规整的 144-SM GPU 内部结构示意图（图顶原始标签为 `Nvidia GH100, 8x GPC, 72x TPC, 144x SM, 48MB L2 Cache, 6144-Bit HBM, 5nm TSMC (Estimate)`），直观展现旗舰数据中心 GPU 极度规整的硅片复制哲学：
  - 顶部为 `16x Lane PCIe Host Interface` 与橙色的 `GigaThread Engine`（标注负责 Thread Block Scheduling to SMs）；
  - 主体由上下各 4 个、共 **8 个 GPC** 构成（左上角为 3D GPC，其余 7 个为 Compute GPC），细分为 **72 个 TPC** 与 **144 个 SM**（大片紧密排列的亮绿色计算单元阵列）；
  - 芯片正中为两块各 24 MB、合计 **48 MB 的共享 L2 缓存**（每个 512-bit 内存控制器对应 4 MB）；
  - 左右两侧对称排布 **6 组 1024-bit HBM 堆栈**（共 6144-bit 显存位宽），底部为 **NVLinks** 高速互联接口。

---

## 四、核心思想二：SIMD 向量执行与控制流发散（Slides 24–41）

### Slide 24 · 观察数据并行代码的另一重要性质
![Slide 24：forall 循环中所有迭代执行完全相同的运算逻辑](/assets/slides/03_basicarch/slide-24.jpg)

再次审视我们在假想数据并行语言中的 `sinx` 程序：

```c
void sinx(int N, int terms, float* x, float* result)
{
    // 声明各次循环迭代彼此独立
    forall (int i from 0 to N-1)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++)
        {
            value += sign * numer / denom;
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **关键观察**：这段代码还具有另一个极为重要的性质——**并行性存在于循环的各个迭代之间，且所有迭代执行的都是完全相同的操作：对单个输入数值求正弦值**（Another interesting property of this code: Parallelism is across iterations of the loop. All the iterations of the loop do the same thing: evaluate the sine of a single input number）。
- 既然成百上千个数据元素都在执行同一套运算步骤，我们就不必为每个元素都重复配置一套昂贵的取指与译码控制电路。

### Slide 25 · 核心思想二：增加 ALU 实现 SIMD 向量处理
![Slide 25：单核内部配备 8 个 ALU 共享同一取指译码单元的 SIMD 核心结构](/assets/slides/03_basicarch/slide-25.jpg)

- **核心思想 2**（Idea #2）：**将管理单条指令流的成本与硬件复杂度分摊到许多个 ALU 上**（Amortize cost/complexity of managing an instruction stream across many ALUs）。
- **SIMD 处理**（Single Instruction, Multiple Data，单指令多数据）：
  - **同一条指令被广播给核心内的所有 ALU**（Same instruction broadcast to all ALUs）；
  - **在所有 ALU 上同步并行执行**（Executed in parallel on all ALUs）。
- **图示剖析**：左侧单核内部依然只有 **1 套**橙色的 `Fetch/Decode` 前端，但下方原本的 1 个 ALU 扩展成了 **8 个并排的 ALU**（`ALU 0` 至 `ALU 7`）；底部的蓝灰色 `Execution Context` 寄存器也相应加宽为 **8 路向量寄存器**（每条寄存器细分为 8 个数据通道），以便在同一时钟周期同时供给 8 组操作数。

### Slide 26 · 传统标量指令流无法自动利用 SIMD 硬件
![Slide 26：传统标量指令流在 8 宽 SIMD 核心上每次仅处理一个元素](/assets/slides/03_basicarch/slide-26.jpg)

右侧列出原先编译得到的标量汇编序列：

```asm
ld   r0, addr[r1]
mul  r1, r0, r0
mul  r1, r1, r0
...
st   addr[r2], r0
```

- **问题回顾**：回顾最初编译生成的程序——该指令流使用**标量指令**操作**标量寄存器**（例如 32 位浮点数），**每次只处理一个数组元素**（Instruction stream processes one array element at a time using scalar instructions on scalar registers, e.g., 32-bit floats）。
- 若直接将该标量二进制程序放到左侧拥有 8 个 ALU 的 SIMD 核心上运行，每个时钟周期仅有 1 个 ALU 在工作，其余 7 个 ALU 全部闲置。

### Slide 27 · 标量程序对照视图
![Slide 27：标量 C 代码与标量汇编指令的对应关系](/assets/slides/03_basicarch/slide-27.jpg)

本页将原始标量 C 代码与编译所得的标量汇编并排呈现，作为后续向量化版本的对照基准：

```c
void sinx(int N, int terms, float* x, float* result)
{
    for (int i = 0; i < N; i++)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++)
        {
            value += sign * numer / denom;
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

```asm
ld   r0, addr[r1]
mul  r1, r0, r0
mul  r1, r1, r0
...
st   addr[r2], r0
```

- **原始编译程序**：使用标量指令操作标量寄存器（例如 32 位 `float`），每次循环仅处理一个数组元素。

### Slide 28 · 向量程序：使用 AVX 内建函数（Intrinsics）
![Slide 28：使用 x86 AVX Intrinsics 改写的 8 路向量化 sinx 程序](/assets/slides/03_basicarch/slide-28.jpg)

C 语言程序员可以直接调用处理器提供的 **AVX 内建函数**（Intrinsics available to C programmers），手动将 `sinx` 改写为每次步进 8 个元素（图中红框重点标出 `i+=8`）的 8 路单精度浮点向量程序：

```c
#include <immintrin.h>

void sinx(int N, int terms, float* x, float* result)
{
    float three_fact = 6; // 3!
    for (int i = 0; i < N; i += 8)
    {
        __m256 origx = _mm256_load_ps(&x[i]);
        __m256 value = origx;
        __m256 numer = _mm256_mul_ps(origx, _mm256_mul_ps(origx, origx));
        __m256 denom = _mm256_broadcast_ss(&three_fact);
        int sign = -1;

        for (int j = 1; j <= terms; j++)
        {
            // value += sign * numer / denom
            __m256 tmp = _mm256_div_ps(_mm256_mul_ps(_mm256_set1ps(sign), numer), denom);
            value = _mm256_add_ps(value, tmp);

            numer = _mm256_mul_ps(numer, _mm256_mul_ps(origx, origx));
            denom = _mm256_mul_ps(denom, _mm256_broadcast_ss((2 * j + 2) * (2 * j + 3)));
            sign *= -1;
        }
        _mm256_store_ps(&result[i], value);
    }
}
```

- **代码要点**：`__m256` 表示 256 位向量寄存器类型，可容纳 8 个 32 位单精度浮点数；`_mm256_load_ps` 与 `_mm256_store_ps` 一次性读写 8 个连续元素；`_mm256_mul_ps`、`_mm256_div_ps` 与 `_mm256_add_ps` 对全部 8 个通道并行执行算术运算。（注：原幻灯片为示意写法，实际 AVX 头文件中的广播函数名为 `_mm256_set1_ps`，而 `_mm256_broadcast_ss` 接收 `float const*` 指针。）

### Slide 29 · 向量程序及其编译生成的向量汇编指令
![Slide 29：AVX 向量化 C 程序编译生成 256 位向量汇编指令序列](/assets/slides/03_basicarch/slide-29.jpg)

左侧展示向量化 `sinx` 代码（本页输出参数名写作 `float* sinx`，符号广播写作 `_mm256_broadcast_ss(sign)`）；右侧给出编译生成的 256 位向量汇编指令序列：

```c
#include <immintrin.h>

void sinx(int N, int terms, float* x, float* sinx)
{
    float three_fact = 6; // 3!
    for (int i = 0; i < N; i += 8)
    {
        __m256 origx = _mm256_load_ps(&x[i]);
        __m256 value = origx;
        __m256 numer = _mm256_mul_ps(origx, _mm256_mul_ps(origx, origx));
        __m256 denom = _mm256_broadcast_ss(&three_fact);
        int sign = -1;

        for (int j = 1; j <= terms; j++)
        {
            // value += sign * numer / denom
            __m256 tmp = _mm256_div_ps(_mm256_mul_ps(_mm256_broadcast_ss(sign), numer), denom);
            value = _mm256_add_ps(value, tmp);

            numer = _mm256_mul_ps(numer, _mm256_mul_ps(origx, origx));
            denom = _mm256_mul_ps(denom, _mm256_broadcast_ss((2 * j + 2) * (2 * j + 3)));
            sign *= -1;
        }
        _mm256_store_ps(&sinx[i], value);
    }
}
```

```asm
vloadps  xmm0, addr[r1]
vmulps   xmm1, xmm0, xmm0
vmulps   xmm1, xmm1, xmm0
...
...
...
...
...
...
vstoreps addr[xmm2], xmm0
```

- **编译结果说明**：编译后的程序使用**向量指令**操作 **256 位向量寄存器**，**同时处理八个数组元素**（Processes eight array elements simultaneously using vector instructions on 256-bit vector registers）。（注：幻灯片汇编示意沿用了 `xmm` 命名，实际 x86 AVX 256 位寄存器名为 `ymm0`–`ymm15`。）

### Slide 30 · 16 个 SIMD 核心：同时并行处理 128 个元素
![Slide 30：16 核与每核 8 宽 SIMD 结合总计 128 个 ALU 并行处理 128 个元素](/assets/slides/03_basicarch/slide-30.jpg)

将**多核**（Idea #1）与**核内 SIMD**（Idea #2）正交组合：

- **硬件规模**：右侧为 4×4 阵列的 **16 个核心**，每颗核心配备 1 套 `Fetch/Decode` 前端、**8 个 SIMD ALU** 以及 8 宽向量执行上下文；
- **图示底部汇总**：**16 个核心、128 个 ALU、16 条同时执行的指令流**（16 cores, 128 ALUs, 16 simultaneous instruction streams）；
- **数据吞吐**：左侧 16 条指令流中，每条指令流一次读入 8 个小方框代表的数据元素、输出 8 个计算结果，整颗芯片在同一时钟周期可并行推进 **128 个元素**的计算。

### Slide 31 · 数据并行抽象对多核与 SIMD 的统一价值
![Slide 31：forall 数据并行抽象同时赋能编译器生成多核线程与 SIMD 向量代码](/assets/slides/03_basicarch/slide-31.jpg)

回到假想数据并行语言的 `forall` 程序：

```c
void sinx(int N, int terms, float* x, float* result)
{
    // 声明各次循环迭代彼此独立
    forall (int i from 0 to N-1)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++)
        {
            value += sign * numer / denom
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **编译器洞察**：编译器既知道所有循环迭代相互独立，又知道**同一段循环体将被反复执行在大量数据元素上**（Compiler understands loop iterations are independent, and that same loop body will be executed on a large number of data elements）。
- **双重代码生成**：这一高层数据并行抽象使编译器能够**同时自动生成多核并行线程代码以及核内 SIMD 向量指令**（Abstraction facilitates automatic generation of both multi-core parallel code, and vector instructions to make use of SIMD processing capabilities within a core），而无需程序员手写底层 `pthreads` 与 AVX 内建函数。

### Slide 32 · 条件分支在 SIMD 上如何执行？（第 1 步：分支前）
![Slide 32：SIMD 面临 if-else 条件分支时的无条件代码执行阶段](/assets/slides/03_basicarch/slide-32.jpg)

假设下面这段包含 `if-else` 条件分支的逻辑要对输入数组 `A` 的每一个元素执行，并将结果写入输出数组 `result`：

```c
<unconditional code>
float x = A[i];

if (x > 0) {
    float tmp = exp(x, 5.f);
    tmp *= kMyConst1;
    x = tmp + kMyConst2;
} else {
    float tmp = kMyConst1;
    x = 2.f * tmp;
}

<resume unconditional code>
result[i] = x;
```

- **图示解读**：左侧向下箭头表示时间轴（Time / clocks），横排为同一核心内的 8 个 SIMD 执行通道（`ALU 1`、`ALU 2`、…、`ALU 8`）。在抵达条件语句 `if (x > 0)` 之前，所有 8 个 ALU 同步满载执行 `<unconditional code>` 与 `float x = A[i];`。

### Slide 33 · 条件分支在 SIMD 上如何执行？（第 2 步：条件求值）
![Slide 33：8 个 SIMD 通道各自求值条件得到真假掩码](/assets/slides/03_basicarch/slide-33.jpg)

- **执行步进**：时间推进至条件判断 `if (x > 0)`。
- **图示解读**：8 个 ALU 各自对本通道负责的 `x` 求值，得到 8 位布尔掩码（图中从左到右依次为 **T、T、F、T、F、F、F、F**）：
  - `ALU 1`、`ALU 2`、`ALU 4` 判定为 **T**（True，黄色字母），需要走 `if` 分支；
  - `ALU 3`、`ALU 5`、`ALU 6`、`ALU 7`、`ALU 8` 判定为 **F**（False，灰白色字母），需要走 `else` 分支。
- 由于这 8 个 ALU 共享唯一一条指令流，核心不可能在同一周期内让一部分 ALU 执行 `if` 体、另一部分同时执行 `else` 体。

### Slide 34 · 掩码屏蔽（Mask）ALU 输出与性能折损
![Slide 34：通过执行掩码先后串行执行 if 与 else 分支并丢弃未激活 ALU 输出](/assets/slides/03_basicarch/slide-34.jpg)

面对通道间的条件分化，SIMD 核心通过**掩码屏蔽并丢弃未命中 ALU 的输出**（Mask / discard output of ALU），**先后串行执行两个分支的指令**：

1. **先执行 `if` 分支**（右侧黄色高亮的三行语句：`float tmp = exp(x, 5.f);`、`tmp *= kMyConst1;`、`x = tmp + kMyConst2;`）：仅判定为 `T` 的 `ALU 1`、`ALU 2`、`ALU 4` 执行有效计算（黄色实心竖条），其余 5 个 ALU 被掩码屏蔽（标以红色 `×`），其计算结果被丢弃；
2. **再执行 `else` 分支**（右侧浅蓝色高亮的两行语句：`float tmp = kMyConst1;`、`x = 2.f * tmp;`）：此时判定为 `F` 的 `ALU 3`、`ALU 5`、`ALU 6`、`ALU 7`、`ALU 8` 执行有效计算（浅蓝色实心竖条），而 `ALU 1`、`ALU 2`、`ALU 4` 则被屏蔽（标以红色 `×`）。

- **核心代价**：
  - **并非所有 ALU 都在做有用功**（Not all ALUs do useful work!）；
  - **最坏情况：仅发挥峰值性能的 $1/8$**（Worst case: 1/8 peak performance —— 例如 8 个元素中仅有 1 个落入开销巨大的分支，其余 7 个 ALU 全程陪跑浪费）。

### Slide 35 · 分支汇合后：恢复满载性能
![Slide 35：if-else 结束后所有 8 个 ALU 重新汇合全速执行后续无条件代码](/assets/slides/03_basicarch/slide-35.jpg)

- **分支汇合恢复全速**：**分支之后继续以全性能执行**（After branch: continue at full performance）。
- **图示解读**：当 `if` 与 `else` 两条路径均执行完毕、控制流重新汇合到 `<resume unconditional code>` 与 `result[i] = x;` 后，掩码全部解除，所有 8 个 ALU 重新同步满载运行，恢复 100% 的 SIMD 吞吐效率。

### Slide 36 · 核心术语：指令流一致性与发散执行
![Slide 36：指令流一致性与发散执行定义](/assets/slides/03_basicarch/slide-36.jpg)

- **指令流一致性**（Instruction stream coherence，又称一致执行 / coherent execution）：
  - 同一段指令序列适用于同时被处理的所有数据元素；
  - 一致执行是高效利用 **SIMD 处理资源**的必要条件；
  - 但一致执行**并不是跨核心并行化的必要条件**，因为每个核心都具备独立取指与译码不同指令流的能力。
- **发散执行**（Divergent execution）：
  - 缺乏指令流一致性的状态（同一 SIMD 向量内各通道走向不同的控制流分支）。
- **重要区分**：切勿将这里的**指令流一致性**（instruction stream coherence）与**缓存一致性**（cache coherence，本课程后续的重大核心主题）混淆。

### Slide 37 · 现代 CPU 上的 SIMD 执行（显式 SIMD）
![Slide 37：现代 CPU 的 SSE 与 AVX 显式 SIMD 指令集及编译期向量化机制](/assets/slides/03_basicarch/slide-37.jpg)

- **主流 x86 SIMD 指令集宽度**：
  - **SSE 指令**：128 位运算，可处理 $4 \times 32\text{ bit}$ 或 $2 \times 64\text{ bit}$（即 4 宽单精度浮点向量）；
  - **AVX 指令**：256 位运算，可处理 $8 \times 32\text{ bit}$ 或 $4 \times 64\text{ bit}$（即 8 宽单精度浮点向量）。
- **向量指令由编译器生成**（Instructions are generated by the compiler），常见来源有三种：
  - 程序员调用内建函数（intrinsics）显式请求向量化；
  - 通过并行语言语义传达并行性（如前文的 `forall` 示例）；
  - 编译器通过对普通循环进行依赖分析自动推断并行性（自动向量化非常困难，即便是顶尖编译器面对任意 C/C++ 代码也往往力不从心）。
- **核心术语——显式 SIMD**（explicit SIMD）：SIMD 并行化是在**编译期**完成的：
  - 你可以直接检查生成的程序二进制文件，在反汇编结果中亲眼看到向量指令（例如 `vstoreps`、`vmulps` 等）。

### Slide 38 · 现代 GPU 上的 SIMD 执行（隐式 SIMD）
![Slide 38：现代 GPU 的隐式 SIMD 执行模式与数据并行硬件接口](/assets/slides/03_basicarch/slide-38.jpg)

- **隐式 SIMD**（Implicit SIMD）：
  - 编译器生成的是**标量二进制指令**（scalar instructions，指令流本身仅描述单个数据实例的计算）；
  - 但在硬件上，该程序的 $N$ 个实例**总是被同时一起运行**：
    ```c
    execute(my_function, N) // 同时执行 my_function N 次
    ```
  - 换言之，**硬件本身的接口就是数据并行的**（the interface to the hardware itself is data-parallel）；
  - 由**硬件**（而非编译器）负责把来自多个程序实例的同一条指令，同时调度到 SIMD ALU 上对不同数据执行。
- **GPU 的 SIMD 宽度与发散风险**：
  - 绝大多数现代 GPU 的 SIMD 宽度介于 **8 到 32** 之间；
  - 因此，**控制流发散会成为极为严重的性能瓶颈**——编写不佳的代码可能只能达到机器峰值能力的 **$1/32$**！

### Slide 39 · 实例：Intel Core i9（Coffee Lake）与 CMU 校园机器
![Slide 39：Intel Core i9 Coffee Lake 8 核 8 宽 SIMD 架构及 CMU 实验室机器参数](/assets/slides/03_basicarch/slide-39.jpg)

左侧绘出了 2×4 共 8 颗核心，每颗核心包含 1 个 `Fetch/Decode`、8 个 SIMD ALU（`ALU 0` 至 `ALU 7`）和 8 宽 `Execution Context`：

- **代表处理器**：**Intel Core i9（Coffee Lake）**
  - **8 个核心**（8 cores）；
  - **每个核心 8 个 SIMD ALU**（支持 AVX2 指令，全芯片共 64 路浮点 SIMD 通道）。
- **CMU 校园计算资源参考**（On campus）：
  - **GHC 机房机器**：4 个核心，每核 8 个 SIMD ALU；
  - **GHC 5207 机房机器**（旧 GHC 3000 机器）：6 个核心，每核 4 个 SIMD ALU；
  - **latedays 集群 CPU**：6 个核心，每核 8 个 SIMD ALU（注：原图此处拼写笔误写作 `per code`，意为 `per core`）。

### Slide 40 · 实例：NVIDIA GTX 480 GPU
![Slide 40：NVIDIA GTX 480 的 15 个核心与每核 32 个 SIMD ALU 架构示意](/assets/slides/03_basicarch/slide-40.jpg)

- **机器定位**：CMU Gates 5 实验室的 GPU（in the Gates 5 lab）。
- **硬件规格与图示结构**：
  - **15 个核心**（15 cores，图中按 4×4 缺右下角排列了 15 颗流多处理器 SM）；
  - **每个核心 32 个 SIMD ALU**（32 SIMD ALUs per core，每颗核心内部分为上下两组，每组由 1 个橙色取指译码模块控制 16 个黄色 ALU，总计 $15 \times 32 = 480$ 个 ALU）；
  - 峰值单精度算力：**1.3 TFLOPS**。

### Slide 41 · 第一部分总结：并行执行的多种形态
![Slide 41：现代处理器中多核、SIMD 与超标量三种并行执行形态汇总](/assets/slides/03_basicarch/slide-41.jpg)

现代处理器同时融合了多种并行执行机制：

- **多核**（Multi-core）：使用多个处理器核心
  - 提供**线程级并行**（thread-level parallelism）：在各个核心上同时运行完全不同的指令流；
  - 由**软件决定**何时创建线程（例如调用 `pthreads` API）。
- **SIMD**：在单个核心内由同一条指令流控制多个 ALU
  - 面向数据并行工作负载的高效硬件设计：将取指与控制开销分摊到众多 ALU 上；
  - 向量化既可由编译器在编译期完成（**显式 SIMD**），也可由硬件在运行时完成（**隐式 SIMD**）；
  - 元素间缺乏依赖这一事实在**执行前已知**（通常由程序员显式声明，或由高级编译器通过循环分析推断）。
- **超标量**（Superscalar）：在单个核心内挖掘同一条指令流中的指令级并行（ILP），并行执行来自同一指令流的不同指令
  - 并行性由**硬件在运行期自动且动态地发现**（对程序员透明不可见）。
- **延伸课程**：更多底层微架构设计细节可参见计算机体系结构设计课程（如 CMU 18-447）。

---

## 五、第二部分：访存挑战——延迟、带宽、缓存与预取（Slides 42–49）

### Slide 42 · 第二部分：访问内存
![Slide 42：第二部分访问内存章节扉页](/assets/slides/03_basicarch/slide-42.jpg)

本节进入**第二部分：访问内存**（Part 2: accessing memory）。第一部分大幅扩张了芯片的计算吞吐能力，但算术单元能否吃饱，完全取决于存储系统能否克服延迟与带宽的双重约束。

### Slide 43 · 核心术语：内存延迟与内存带宽
![Slide 43：内存延迟与内存带宽定义](/assets/slides/03_basicarch/slide-43.jpg)

- **内存延迟**（Memory latency）：
  - 处理器发出的单次内存请求（如 `load` 或 `store`）被内存系统完成服务所耗费的时间；
  - **示例**：100 个时钟周期（100 cycles）、100 纳秒（100 nsec）。
- **内存带宽**（Memory bandwidth）：
  - 内存系统向处理器持续供给数据的速率；
  - **示例**：20 GB/s。

### Slide 44 · 现实世界类比：跨城迁移 EB 级数据
![Slide 44：从匹兹堡数据中心向纽约传输 100 PB 与 1 EB 数据的延迟与带宽计算](/assets/slides/03_basicarch/slide-44.jpg)

用现实中的超大规模数据搬运问题来建立对**延迟**与**带宽**本质区别的直觉：

- **问题设定**：如果我们需要迁移艾字节（Exabytes）级数据该怎么办？
  - 将 $X$ 字节的数据从**匹兹堡**（Pittsburgh）数据中心搬运到**纽约**（New York）；
  - 两地公路距离约 **370 英里，开车约需 6.5 小时**（图中绿色文字：`370 miles ~ 6.5 Hours`）。
- **通过网络传输（假设速率为 25 MB/s）**：
  - **100 PB** 条目（原幻灯片算式写作 `1e+11B / 25mb/s = 1.1 hours`）；
  - **1 EB** 条目：

$$\frac{10^{18}\text{ B}}{25\text{ MB/s}} \approx 1{,}267\text{ 年}$$

> 注：原幻灯片在 `100 PB` 下方将字节数笔误写为 $10^{11}\text{ B}$（对应 $100\text{ GB}$，传输约需 $1.1$ 小时；实际的 $100\text{ PB} = 10^{17}\text{ B}$ 在 $25\text{ MB/s}$ 速率下约需 $126.7$ 年），而 $1\text{ EB} = 10^{18}\text{ B}$ 在 $25\text{ MB/s}$ 下确为约 $1{,}267$ 年。相比之下，直接把硬盘装上卡车从匹兹堡运往纽约，虽然单次运送的**延迟**高达 6.5 小时，但等效**带宽**远胜普通网络。

### Slide 45 · 现实案例：AWS Snowmobile 数据迁移卡车
![Slide 45：AWS 发布会现场驶上舞台的 AWS Snowmobile 集装箱存储卡车](/assets/slides/03_basicarch/slide-45.jpg)

本页展示了 **AWS Snowmobile** 在发布会现场驶上舞台的实景照片：一台牵引着 45 英尺加固集装箱、单车可装载高达 100 PB 数据的重型半挂卡车（背景大屏上可见 Amazon 标识及 “We're Going To Need A Bigger Box” 标语）。

- **体系结构启示**：AWS Snowmobile 是**高延迟、超高带宽**的经典例证——尽管单程运输延迟以小时计，但单次满载百 PB 级数据折算出的有效带宽极其惊人。现代并行计算硬件（尤其是 GPU）的内存与执行设计，正是在类似的延迟与带宽权衡中做出的工程选择。

### Slide 46 · 处理器停顿（Stalls）
![Slide 46：因内存加载数据依赖导致的处理器停顿示意](/assets/slides/03_basicarch/slide-46.jpg)

- **停顿的定义**：当处理器因为当前指令**依赖于前面尚未完成的指令**，导致无法继续执行指令流中的下一条指令时，就会发生**停顿**（A processor "stalls" when it cannot run the next instruction in an instruction stream because of a dependency on a previous instruction）。
- **访问内存是引发停顿的主要元凶**（Accessing memory is a major source of stalls）：

```asm
ld   r0, mem[r2]
ld   r1, mem[r3]
add  r0, r0, r1
```

- **依赖分析**：`add` 指令依赖于前两条加载指令——在 `mem[r2]` 与 `mem[r3]` 处的数据真正从内存取回之前，处理器绝对无法执行 `add r0, r0, r1`。
- **访存耗时的量级**：访问主存通常需要**数百个时钟周期**（Memory access times ~ 100's of cycles）。
  - 内存的访问时间（access time）本质上就是对**延迟**（latency）的度量。

### Slide 47 · 回顾：处理器为何需要缓存？
![Slide 47：多核 CPU 的三级缓存层次与 DDR3 主存带宽结构图](/assets/slides/03_basicarch/slide-47.jpg)

- **回顾提问**：处理器为什么需要配备缓存？（Review: why do processors have caches?）
- **典型多核 CPU 存储层次图解**：
  - 芯片上集成从 `Core 1` 到 `Core N` 的多个核心（每颗核心含 1 个橙色 `Fetch/Decode`、8 个黄色 SIMD ALU 与蓝灰色执行上下文）；
  - 每颗核心配备私有的 **L1 缓存（32 KB）** 与 **L2 缓存（256 KB）**；
  - 所有核心共享一块较大的片上 **L3 缓存（8 MB）**；
  - L3 缓存经由一条 **25 GB/sec** 的双向内存总线连接至片外 **DDR3 DRAM 主存**（容量为数 GB 级别，Gigabytes）。

### Slide 48 · 缓存缩短停顿时长（降低延迟）
![Slide 48：缓存驻留数据可显著降低访存延迟并向 CPU 提供高带宽](/assets/slides/03_basicarch/slide-48.jpg)

- **核心机制**：**缓存缩短了停顿的时间长度，即直接降低延迟**（Caches reduce length of stalls / reduce latency）。
- **运行效果**：
  - 当工作数据驻留在片上缓存中时，处理器可以高效运行（Processors run efficiently when data is resident in caches）；
  - **缓存降低了内存访问延迟**（Caches reduce memory access latency*）。
- **底部脚注**：\* **缓存同时也为 CPU 提供了极高带宽的数据传输能力**（\* Caches also provide high bandwidth data transfer to CPU —— 相比 25 GB/sec 的片外 DRAM 总线，片上多级缓存不仅访问延迟低得多，带宽也高出几个数量级）。

### Slide 49 · 预取减少停顿（隐藏延迟）
![Slide 49：硬件预取器提前预测访存地址并发起加载使后续指令命中缓存](/assets/slides/03_basicarch/slide-49.jpg)

- **硬件预取逻辑**：所有现代 CPU 都内置了将数据提前**预取**（prefetching）入缓存的硬件逻辑：
  - 动态分析程序的访存模式，预测程序很快将要访问的数据地址。
- **隐藏延迟的原理**：当程序真正执行到加载指令时，目标数据已提前抵达并驻留在缓存中，从而消除了停顿（原题特意在 **hides** 下加了着重下划线——预取并未缩短单次 DRAM 访问的物理延迟，而是把这段等待时间**隐藏**在前面的计算过程中）。
- **指令时间线图示**：

```asm
predict value of r2, initiate load   ─┐  (提前发起预取)
predict value of r3, initiate load   ─┼─┐
...                                   │ │
...                                   │ │
...                                   │ │
...  <── data arrives in cache ───────┘ │
...  <── data arrives in cache ─────────┘
...
ld   r0, mem[r2]   ]  ← 这些加载全部命中缓存（These loads are cache hits）
ld   r1, mem[r3]   ]
add  r0, r0, r1
```

- **副作用警示**（Note）：如果预取器预测失误，预取反而会**拖累性能**——白白**占用宝贵的内存带宽**（hogs bandwidth），并把原本有用的数据挤出缓存从而**污染缓存**（pollutes caches）。（课程后续会更深入地探讨。）

---

## 六、核心思想三：硬件多线程与吞吐量计算（Slides 50–64）

### Slide 50 · 多线程减少停顿（隐藏延迟）
![Slide 50：通过在同一核心上交错执行多个线程来隐藏访存停顿](/assets/slides/03_basicarch/slide-50.jpg)

- **核心思想**：**在同一颗处理器核心上交错执行多个线程，以隐藏访存停顿**（Idea: interleave processing of multiple threads on the same core to hide stalls）。
- **技术本质**：与硬件预取相同，**多线程是一种延迟隐藏（latency hiding）技术，而不是延迟降低（latency reducing）技术**——单个线程遭遇访存时等待的物理周期数并未减少，只是处理器把原本空转的周期拿去推进其他就绪线程的计算。

### Slide 51 · 多线程隐藏停顿示意（第 1 步：单核单线程基准）
![Slide 51：1 个 8 宽 SIMD 核心运行单个硬件线程处理元素 0 到 7](/assets/slides/03_basicarch/slide-51.jpg)

- **右侧硬件配置**：**1 个核心**（1 个硬件线程）——包含 1 套 `Fetch/Decode`、8 个 SIMD ALU（`ALU 0` 至 `ALU 7`）以及 1 份执行上下文（`Exec Ctx`）。
- **左侧时间轴**（Time 轴向下推进）：`Thread 1` 在该核心上以 8 宽 SIMD 方式处理数组元素 `0 … 7`（上方 8 个小方框表示 8 个并行数据元素，蓝灰色条带表示线程正在占用 ALU 执行指令）。

### Slide 52 · 多线程隐藏停顿示意（第 2 步：在核内扩展至 4 个硬件线程上下文）
![Slide 52：1 个核心内保留 4 套独立执行上下文以支持 4 个硬件线程](/assets/slides/03_basicarch/slide-52.jpg)

- **右侧硬件配置**：**1 个核心**（4 个硬件线程）——核心依然只有 **1 套** `Fetch/Decode` 和 **8 个** SIMD ALU，但下方用于保存寄存器状态的片上存储被复制为 **4 套独立的执行上下文**（编号 ①、②、③、④）。
- **左侧并发工作划分**：4 个线程各自负责一段连续的 8 元素切片：
  - **Thread 1（①）**：处理元素 `0 … 7`；
  - **Thread 2（②）**：处理元素 `8 … 15`；
  - **Thread 3（③）**：处理元素 `16 … 23`；
  - **Thread 4（④）**：处理元素 `24 … 31`。
- 此时核心首先启动并执行 Thread 1（①）。

### Slide 53 · 多线程隐藏停顿示意（第 3 步：Thread 1 遭遇访存停顿）
![Slide 53：Thread 1 触发访存停顿进入长耗时等待状态直至再次可运行](/assets/slides/03_basicarch/slide-53.jpg)

- **停顿发生**：Thread 1 执行一小段指令后发起一次高延迟内存加载，触发 **Stall**（图中黄色爆炸星标）。
- 黄色向下渐变箭头代表漫长的访存等待期；直到内存数据返回后，Thread 1 才重新变为 **Runnable**（可运行）状态。如果核心仅支持单线程，这整段黄色等待时间内全部 8 个 ALU 都会被迫空转。

### Slide 54 · 多线程隐藏停顿示意（第 4 步：核内轮转交错执行隐藏全部停顿）
![Slide 54：4 个硬件线程遇阻时无缝切换使 ALU 持续保持满载运行](/assets/slides/03_basicarch/slide-54.jpg)

- **交错调度全流程**：
  1. 当 **Thread 1** 触发 **Stall** 进入等待时，核心立即在硬件层面零开销切换至已就绪的 **Thread 2**；
  2. 当 **Thread 2** 也遭遇访存 **Stall** 时，核心无缝切换至 **Thread 3**；
  3. 当 **Thread 3** 同样触发 **Stall** 时，核心再切换至 **Thread 4**；
  4. 待 **Thread 4** 发起访存并进入 **Stall** 时，最早等待的 **Thread 1** 的数据已经从内存返回并进入 **Runnable** 状态，核心立刻切回 **Thread 1** 完成剩余计算（**Done!**），接着依次切回已就绪的 **Thread 2**（**Done!**）、**Thread 3** 与 **Thread 4**。
- **核心收益**：虽然每个线程自身都经历了同样漫长的访存延迟，但在任意一个时钟周期内，核心的 8 个 ALU 都在为某个可运行线程执行有用运算，从而几乎完全隐藏了访存停顿。

### Slide 55 · 吞吐量计算的核心权衡（Throughput Computing Trade-off）
![Slide 55：吞吐量导向系统通过容忍单线程完成时间拉长来换取整体系统吞吐量提升](/assets/slides/03_basicarch/slide-55.jpg)

本页将视图单独聚焦于 **Thread 1** 的执行时间轴，用一段黑色竖线标尺突出了 Thread 1 从重新变为 **Runnable** 到真正再次获得 ALU 执行之间的空白等待间隙：

- **间隙说明**：在这段时间内，Thread 1 其实已经处于**可运行**（runnable）状态，但它并没有立即被处理器执行——因为核心此时正在运行另一个线程（During this time, this thread is runnable, but it is not being executed by the processor. The core is running some other thread.）。
- **吞吐量导向系统的核心理念**（Key idea of throughput-oriented systems）：
  - **为了在运行多线程时提升整体系统吞吐量，可以接受潜在地拉长任意单个线程完成其工作所需的时间**（Potentially increase time to complete work by any one thread, in order to increase overall system throughput when running multiple threads）。

### Slide 56 · 存储执行上下文：有限的片上资源
![Slide 56：将核心片上用于保存执行上下文或 L1 缓存的存储空间视为固定有限资源](/assets/slides/03_basicarch/slide-56.jpg)

- **资源约束**：**将用于保存执行上下文的片上存储空间视为一种有限资源**（Consider on-chip storage of execution contexts a finite resource；注：原图此处笔误写作 `on ship`，意为 `on-chip`）。
- **图示剖析**：核心上半部分为 `Fetch/Decode` 和 8 个 SIMD ALU，下半部分大片蓝灰色矩形代表固定容量的**上下文存储区（或 L1 缓存）**（Context storage / or L1 cache）。如何在有限的片上存储预算中切分线程上下文，直接决定了核心的并发线程数与延迟隐藏上限。

### Slide 57 · 方案 A：大量小上下文（强延迟隐藏能力）
![Slide 57：1 个核心划分出 16 个较小硬件线程上下文获得极强延迟隐藏能力](/assets/slides/03_basicarch/slide-57.jpg)

- **配置说明**：**1 个核心——16 个硬件线程，每个线程仅分配较小的片上工作集存储空间**（16 hardware threads, storage for small working set per thread）。
- **图示细节**：同等大小的蓝灰色片上存储区被切分为 4×4 共 **16 个小格**（编号 ① 至 ⑯）。
- **架构权衡**：驻留的并发硬件线程数量多，因此具备**极高的延迟隐藏能力**（high latency hiding ability）；代价是每个线程所能占用的寄存器或私有片上工作集必须足够小。

### Slide 58 · 方案 B：少量大上下文（弱延迟隐藏能力）
![Slide 58：1 个核心仅划分出 4 个较大硬件线程上下文工作集更大但延迟隐藏能力较弱](/assets/slides/03_basicarch/slide-58.jpg)

- **配置说明**：**1 个核心——4 个硬件线程，每个线程分配较大的工作集存储空间**（4 hardware threads, storage for larger working set per thread）。
- **图示细节**：同样大小的蓝灰色片上存储区仅划分为 2×2 共 **4 个大格**（编号 ① 至 ④），每个线程拥有的片上存储空间是方案 A 的 4 倍。
- **架构权衡**：能够容纳寄存器需求大、工作集更庞大的线程，但由于可供切换的硬件线程数量大幅减少，**延迟隐藏能力较低**（low latency hiding ability）。

### Slide 59 · 硬件支持的多线程：交错多线程与同步多线程
![Slide 59：硬件多线程的核心机制及交错多线程与同步多线程对比](/assets/slides/03_basicarch/slide-59.jpg)

- **硬件支持的多线程**（Hardware-supported multi-threading）：
  - 核心直接在硬件层面管理多个线程的执行上下文；
  - 从所有可运行（runnable）的线程中选取指令执行——**每个时钟周期由处理器硬件（而非操作系统）决定运行哪个线程**；
  - 核心配备的 ALU 数量并没有增加：多线程只是帮助核心在面对访存等高延迟操作时，**更充分地利用现有 ALU 资源**。
- **交错多线程**（Interleaved multi-threading，又称**时间多线程** / temporal multi-threading）：
  - 即前几页幻灯片所演示的模式：每个时钟周期，核心挑选**某一个**线程，将其一条指令送入 ALU 执行。
- **同步多线程**（Simultaneous multi-threading, **SMT**）：
  - 每个时钟周期，核心可以同时从**多个**线程中选取指令，一起发射到不同的 ALU 上执行；
  - 这是**超标量 CPU 设计的自然延伸**；
  - **经典实例**：Intel 超线程技术（**Intel Hyper-threading**，每核心支持 2 个硬件线程）。

### Slide 60 · 硬件多线程总结：收益与代价
![Slide 60：硬件多线程的核心收益与多维度系统代价汇总](/assets/slides/03_basicarch/slide-60.jpg)

- **核心收益**（Benefit）：更高效地利用单个核心的 ALU 计算资源：
  - 隐藏内存访问延迟；
  - 当单条指令流缺乏足够的指令级并行（ILP）时，填满超标量微架构中的多个空闲功能单元。
- **主要代价**（Costs）：
  - 需要额外的片上存储空间来保存多份线程执行上下文；
  - 会增加任意单个线程的独立运行时间（在并行程序中往往可接受，因为我们通常更关注整体吞吐量）；
  - 要求程序提供**更多相互独立的工作**——独立任务数必须**超过物理 ALU 总数**（more independent work than ALUs!）；
  - **严重依赖内存带宽**（Relies heavily on memory bandwidth）：
    - 并发线程数越多 $\to$ 聚合工作集越大 $\to$ 每个线程分摊到的缓存容量越小；
    - 结果导致程序可能更频繁地访问片外主存——多线程虽能隐藏访存延迟，却会急剧推高对内存带宽的需求。

### Slide 61 · 假想多核芯片全景算力与并发度核算
![Slide 61：16 核 8 宽 SIMD 4 硬件线程假想芯片需 512 份独立工作方能满载隐藏延迟](/assets/slides/03_basicarch/slide-61.jpg)

将前文全部三大架构思想融合到一颗假想多核处理器芯片中（右侧 4×4 阵列绘制了 16 颗核心，每核含 1 个取指译码单元、8 个 SIMD ALU 与 4 套硬件线程上下文）：

- **芯片硬件规格**：
  - **16 个核心**（16 cores）；
  - **每个核心 8 个 SIMD ALU**（芯片总计 **128 个 ALU**）；
  - **每个核心 4 个硬件线程**（4 threads per core）。
- **并行与并发规模**：
  - 同一时钟周期内物理上**同时执行 16 条指令流**（16 simultaneous instruction streams，每核 1 条）；
  - 芯片上共驻留 **64 条并发指令流**（64 total concurrent instruction streams，$16 \times 4 = 64$）；
  - 要让整颗芯片以**最大延迟隐藏能力**满载运转，程序需要暴露出高达 $16 \times 4 \times 8 = 512$ 份**相互独立的工作**（512 independent pieces of work are needed to run chip with maximal latency hiding ability）。

### Slide 62 · GPU：极致的吞吐量导向处理器（NVIDIA GTX 480 核心剖析）
![Slide 62：NVIDIA GTX 480 单核心微架构支持 32 宽 Warp 与最多 48 个 Warp 交错执行](/assets/slides/03_basicarch/slide-62.jpg)

本页以 **NVIDIA GTX 480（Fermi 架构）单核心**为例，展示真实 GPU 如何将多核、SIMD 与硬件多线程推向极端：

- **核心图例与内部布局**：
  - 黄色双层方块 = **SIMD 功能单元**，控制逻辑在 **16 个单元之间共享**，每个单元每时钟周期可执行 1 次乘加运算（1 MUL-ADD per clock）；
  - 左侧上半部高亮显示 1 套橙色 `Fetch/Decode` 与 16 个黄色 SIMD 功能单元（下半部另一组暂以灰色示意）；
  - 底部为 **128 KB 执行上下文存储**（Execution contexts，即大容量寄存器文件）以及 **共享内存**（原图写作 "Shared" memory，16+48 KB 可灵活配置为共享内存与 L1 缓存）。
- **执行模型要点**：
  - 指令每次同时操作 **32 份数据**，这组 32 路执行集合称为 **Warp**（线程束）；
  - 直观理解：**1 个 Warp 等价于 1 个发射 32 宽向量指令的线程**（Think: warp = thread issuing 32-wide vector instructions；在 16 个 ALU 上分 2 个时钟周期完成 32 路发射）；
  - 单个核心最多可同时交错调度 **48 个 Warp**（Up to 48 warps are simultaneously interleaved）；
  - 因此，**单颗核心可同时并发处理超过 1,500 个数据元素**（$48 \times 32 = 1{,}536 > 1{,}500$ elements can be processed concurrently by a core）。
- **资料来源**：Fermi Compute Architecture Whitepaper；CUDA Programming Guide 3.1, Appendix G。

### Slide 63 · NVIDIA GTX 480 核心更多细节（双发射组）
![Slide 63：NVIDIA GTX 480 单核内部完整包含两组 16 ALU 与两套取指译码前端共 32 ALU](/assets/slides/03_basicarch/slide-63.jpg)

本页点亮了上一页中置灰的下半部分，呈现 **NVIDIA GTX 480 核心的完整构造**（just for the curious）：

- **双组 SIMD 执行管线**：与上半部分相同，核心内部还有**另一组 16 个 ALU**（配备独立的第二个 `Fetch/Decode` 前端）同步运行上述 Warp 发射过程；
- **单核 ALU 数量**：每颗核心因此拥有 **32 个 ALU**（$2 \times 16 = 32$ ALUs per core）；
- **全芯片 ALU 数量**：整颗芯片配备 15 颗核心，总计 $15 \times 32 = 480$ 个 **ALU**（15 cores × 32 = 480 ALUs per chip）。
- **资料来源**：Fermi Compute Architecture Whitepaper；CUDA Programming Guide 3.1, Appendix G。

### Slide 64 · NVIDIA GTX 480 全芯片并发数据规模
![Slide 64：NVIDIA GTX 480 全芯片 15 颗核心可同时并发处理约 23000 个数据元素](/assets/slides/03_basicarch/slide-64.jpg)

回到包含 **15 颗核心**的 NVIDIA GTX 480 整卡视图：

- **海量并发规模**：回顾 GTX 480 芯片上共有 15 颗核心，每颗核心并发维护 $48 \times 32 = 1{,}536$ 个元素——这意味着**整颗 GPU 同一时刻竟然有约 23,000 份数据处于并发处理状态**（$15 \times 1{,}536 = 23{,}040 \approx 23{,}000$ pieces of data being processed concurrently!）。
- 只有当应用程序能够提供数万量级的独立数据并行任务时，才能充分激活这种极致吞吐量架构的延迟隐藏能力。

---

## 七、CPU 与 GPU 存储层次对比及带宽瓶颈（Slides 65–70）

### Slide 65 · CPU 与 GPU 存储层次结构直接对比
![Slide 65：多核 CPU 与 GPU 在缓存容量、线程数与内存带宽上的存储层次对比](/assets/slides/03_basicarch/slide-65.jpg)

本页上下分栏对比了典型多核 CPU 与 GPU（以 GTX 480 为例）在存储层次与访存延迟应对策略上的根本分野：

| 对比维度 | CPU（上半图） | GPU（下半图） |
| :--- | :--- | :--- |
| **每核私有片上存储** | L1 缓存（32 KB）+ L2 缓存（256 KB），少量线程执行上下文 | 超大执行上下文寄存器文件（128 KB）+ 图形纹理缓存（GFX texture cache, 12 KB）+ 便签式共享内存/L1 缓存（Scratchpad / L1 cache, 64 KB） |
| **片上共享末级缓存** | 大容量 **L3 缓存（8 MB）** | 较小的 **L2 缓存（768 KB）** |
| **片外主存与带宽** | **25 GB/sec** 窄总线 $\leftrightarrow$ DDR3 DRAM（数 GB） | **177 GB/sec** 超宽总线 $\leftrightarrow$ DDR5/GDDR5 DRAM（约 1 GB） |
| **核心设计哲学** | **大缓存、少线程、适中内存带宽**；主要依赖**缓存与硬件预取**对抗访存延迟 | **小缓存、海量线程、超高内存带宽**；主要依赖**大规模硬件多线程**隐藏访存延迟 |

### Slide 66 · 思想实验：超大向量逐元素乘法的算力效率核算
![Slide 66：百万级元素向量逐元素乘法在 GTX 480 上受限于内存带宽仅发挥约 3% 算力效率](/assets/slides/03_basicarch/slide-66.jpg)

- **任务设定**：对两个向量 $A$ 与 $B$ 执行逐元素乘法（`C[i] = A[i] * B[i]`），假设向量非常庞大（**包含数百万个元素**，远超片上缓存容量，图示右侧标出 `very large array!` 与 $A \times B = C$）：
  1. 从主存加载输入 `A[i]`（4 字节）；
  2. 从主存加载输入 `B[i]`（4 字节）；
  3. 计算浮点乘法 `A[i] × B[i]`（1 次 MUL 运算）；
  4. 将结果写回主存 `C[i]`（4 字节）。
- **带宽需求与算力利用率核算**：
  - 每执行 **1 次乘法**（MUL）就需要 **3 次内存访问**（共计 12 字节）；
  - NVIDIA GTX 480 GPU 在 **1.2 GHz** 频率下每时钟周期可执行 **480 次 MUL**（峰值吞吐 $480 \times 1.2\text{ GHz} = 576\text{ GMUL/s}$）；
  - 要让全部 480 个运算单元时刻保持繁忙，所需的内存带宽高达：

$$480 \times 1.2\text{ GHz} \times 12\text{ B} \approx 6.9\text{ TB/s} \quad (\text{按二进制换算约 } 6.4\text{ TB/s})$$

  - 但 GTX 480 的实际显存带宽仅有 **177 GB/sec**！
- **发人深省的结论**（图中红色醒目标注）：
  - **运算单元效率仅约 3%，但它仍然比四核 CPU 快 7 倍！**（~ 3% efficiency… but 7x faster than quad-core CPU! 原因正是两者内存带宽之比约为 $177\text{ GB/s} \div 25\text{ GB/s} \approx 7\times$）；
  - （同样，一颗连接在 25 GB/sec 内存总线上的 2.6 GHz 第四代 Core i7 四核 CPU 在执行这一计算时，也会呈现出同样低下的运算单元利用率。）

### Slide 67 · 带宽受限（Bandwidth Limited）
![Slide 67：当处理器请求数据速率超过内存系统供给能力时延迟隐藏技术无济于事](/assets/slides/03_basicarch/slide-67.jpg)

- **核心论断**：
  - **如果处理器请求数据的速率过高，内存系统根本跟不上。**（If processors request data at too high a rate, the memory system cannot keep up.）
  - **再多的延迟隐藏也无助于解决这一问题。**（No amount of latency hiding helps this. —— 硬件多线程只能掩盖等待时间，无法凭空拓宽物理内存总线的字节传输上限。）
  - **突破带宽限制，是面向吞吐量优化系统的应用开发者面临的普遍核心挑战。**（Overcoming bandwidth limits are a common challenge for application developers on throughput-optimized systems.）

### Slide 68 · 带宽是稀缺的关键资源与算术强度
![Slide 68：通过数据复用、线程协作与提升算术强度来突破带宽瓶颈](/assets/slides/03_basicarch/slide-68.jpg)

既然片外内存带宽如此珍贵，**高性能并行程序必须做到**：

- **精心组织计算以减少访问主存的频次**：
  - **在同一线程内复用先前已加载的数据**（传统的线程内时间局部性优化，traditional intra-thread temporal locality optimizations）；
  - **跨线程共享数据**（线程间协作，inter-thread cooperation，例如利用片上共享缓存或共享内存避免重复从主存拉取同一份数据）。
- **降低数据请求频率（反过来，多做算术运算——在现代芯片上算术几乎是免费的）**：
  - **关键术语——算术强度**（arithmetic intensity）：指令流中**数学运算操作数与数据访存操作数（或访存字节数）之比**（ratio of math operations to data access operations in an instruction stream）；
  - **核心要点**：**程序必须具备足够高的算术强度，才能高效利用现代处理器**（programs must have high arithmetic intensity to utilize modern processors efficiently）。

### Slide 69 · 全讲核心要点总结
![Slide 69：现代处理器三大并行与延迟隐藏核心思想及带宽受限规律总结](/assets/slides/03_basicarch/slide-69.jpg)

- **所有现代处理器都在不同程度上采用的三大核心思想**：
  1. **采用多个处理器核心**（Employ multiple processing cores）：
     - 使用更简洁的核心（拥抱线程级并行，而非无止境堆砌指令级并行）；
  2. **将指令流处理开销分摊到众多 ALU 上（SIMD）**：
     - 以极少的额外控制成本大幅提升算术吞吐能力；
  3. **利用硬件多线程更高效地使用处理资源**：
     - 隐藏访存延迟，尽可能填满所有可用的执行单元。
- **带宽受限的普遍性**：由于现代芯片具有极高的算术运算能力，**无论是在 CPU 还是 GPU 上，许多并行应用程序本质上都是带宽受限的**（bandwidth bound）。
- **CPU 与 GPU 的统一内核**：**GPU 体系结构所运用的正是与 CPU 完全相同的吞吐量计算思想，只是 GPU 将这些理念推向了极致规模**（GPUs push these concepts to extreme scales）。

### Slide 70 · 后续课程必知核心术语表
![Slide 70：本课程后续章节必须熟练掌握的八组计算机体系结构关键术语](/assets/slides/03_basicarch/slide-70.jpg)

在接下来的整个学期中，你必须熟练掌握并准确运用以下术语：

- **多核处理器**（Multi-core processor）
- **SIMD 执行**（SIMD execution）
- **一致控制流**（Coherent control flow）
- **硬件多线程**（Hardware multi-threading）
  - **交错多线程**（Interleaved multi-threading）
  - **同步多线程**（Simultaneous multi-threading）
- **内存延迟**（Memory latency）
- **内存带宽**（Memory bandwidth）
- **带宽受限应用**（Bandwidth bound application）
- **算术强度**（Arithmetic intensity）

---

## 八、综合复习案例与架构全景串联（Slides 71–81）

### Slide 71 · 综合复习序列导言
![Slide 71：用于复习并检验本讲掌握程度的渐进式架构演进示例引导页](/assets/slides/03_basicarch/slide-71.jpg)

- **复习与自测**：下面将通过一组由简入繁的完整演进案例，帮助你复习并检验对本讲的理解——**如果你完全看懂了接下来的这一系列演化，就说明你真正掌握了本讲**（if you understand the following sequence you understand this lecture）。

### Slide 72 · 复习第 1 步：在简单标量处理器上运行代码
![Slide 72：未修改的 sinx 串行代码运行在每周期执行一条指令的简单单核处理器上](/assets/slides/03_basicarch/slide-72.jpg)

- **非常简单的程序**（My very simple program）：利用泰勒级数展开计算 $\sin(x)$：

```c
void sinx(int N, int terms, float* x, float* result)
{
    for (int i = 0; i < N; i++)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++)
        {
            value += sign * numer / denom;
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **非常简单的处理器**（My very simple processor）：单核结构，含 1 套 `Fetch/Decode`、1 个 `ALU (Execute)` 和 1 份 `Execution Context`，**每个时钟周期完成一条指令**（completes one instruction per clock）。

### Slide 73 · 复习第 2 步：单核超标量执行
![Slide 73：单核超标量处理器在运行时自动发现内层循环中的独立运算并在双执行单元上并行执行](/assets/slides/03_basicarch/slide-73.jpg)

- **软件状态**：**未作任何修改的原始程序**（Unmodified program）。
- **处理器升级**：**单核超标量处理器**（1 份 `Execution Context`、2 套 `Fetch/Decode`、2 个执行单元 `Exec 1` 与 `Exec 2`）——**每个时钟周期从单条指令流中最多执行两条指令**（executes up to **two instructions** per clock from **a single instruction stream**）。
- **图示红圈标示的 ILP**：在内层 `for (int j = 1; j <= terms; j++)` 循环中，左侧红圈精准标出了三条彼此独立的表达式计算：
  - `sign * numer / denom`；
  - `x[i] * x[i]`；
  - `(2*j+2) * (2*j+3)`。
- **硬件动态发掘**：这些**指令流中的独立运算由处理器在运行期自动检测**，并**可能被调度到执行单元 1 和执行单元 2 上并行执行**（They are detected by the processor at run-time and may be executed in parallel on execution units 1 and 2）。

### Slide 74 · 复习第 3 步：双核多核执行
![Slide 74：使用 pthreads 将程序改写为双线程在双核处理器上各自每周期执行一条指令](/assets/slides/03_basicarch/slide-74.jpg)

- **软件改动**：**修改程序以创建两条控制线程（两条指令流）**，使用 `pthreads` 将数组一分为二交由工作线程与主线程并行计算：

```c
typedef struct {
    int N;
    int terms;
    float* x;
    float* result;
} my_args;

void parallel_sinx(int N, int terms, float* x, float* result)
{
    pthread_t thread_id;
    my_args args;
    args.N = N / 2;
    args.terms = terms;
    args.x = x;
    args.result = result;
    pthread_create(&thread_id, NULL, my_thread_start, &args); // launch thread
    sinx(N - args.N, terms, x + args.N, result + args.N);     // do work
    pthread_join(thread_id, NULL);
}

void my_thread_start(void* thread_arg)
{
    my_args* thread_args = (my_args*)thread_arg;
    sinx(args->N, args->terms, args->x, args->result);        // do work
}
```

- **硬件形态**：**双核处理器**——每个核心配备独立的 `Fetch/Decode`、`ALU (Execute)` 和 `Execution Context`，**每个核心每时钟周期从各自的一条指令流中执行一条指令**（executes one instruction per clock from an instruction stream on each core）。

### Slide 75 · 复习第 4 步：多核 + 超标量协同执行
![Slide 75：双核超标量处理器在每个核心上每周期均可从各自线程执行最多两条指令](/assets/slides/03_basicarch/slide-75.jpg)

- **软件改动**：同样使用上述 `pthreads` 双线程程序，显式创建两条控制线程（两条指令流）。
- **硬件形态**：**超标量双核处理器**——芯片拥有 2 颗核心，每颗核心内部配备 1 份 `Execution Context`、2 套 `Fetch/Decode` 以及 `Exec 1` 与 `Exec 2` 两个执行单元，**每个核心每时钟周期可从各自的一条指令流中最多执行两条指令**（executes up to two instructions per clock from an instruction stream on each core），从而同时结合线程级并行（TLP）与指令级并行（ILP）。

### Slide 76 · 复习第 5 步：四核处理器与 `forall` 多线程表达
![Slide 76：使用 forall 声明海量独立迭代由四核处理器每核独立运行一条指令流](/assets/slides/03_basicarch/slide-76.jpg)

- **软件改动**：**修改程序以表达大量独立控制线程**——回顾我们在假想数据并行语言中使用的 `forall` 语法：

```c
void sinx(int N, int terms, float* x, float* result)
{
    // 声明各次循环迭代彼此独立
    forall (int i from 0 to N-1)
    {
        float value = x[i];
        float numer = x[i] * x[i] * x[i];
        int denom = 6; // 3!
        int sign = -1;
        for (int j = 1; j <= terms; j++)
        {
            value += sign * numer / denom
            numer *= x[i] * x[i];
            denom *= (2 * j + 2) * (2 * j + 3);
            sign *= -1;
        }
        result[i] = value;
    }
}
```

- **硬件形态**：**四核处理器**（2×2 排列）——每个核心每时钟周期从各自的一条指令流中执行一条指令（executes one instruction per clock from an instruction stream on each core）。

### Slide 77 · 复习第 6 步：四个 8 宽 SIMD 核心
![Slide 77：四核 8 宽 SIMD 处理器每个核心每周期执行一条 8 路向量指令](/assets/slides/03_basicarch/slide-77.jpg)

- **关键观察**：程序必须对**同一个循环体**执行大量迭代（Observation: program must execute many iterations of the **same** loop body）。
- **架构优化**：在多次迭代的执行之间共享同一条指令流——即**单指令多数据**（SIMD，Optimization: share instruction stream across execution of multiple iterations）。
- **硬件形态**：**SIMD 四核处理器**（右侧 4 颗核心，每核 1 套 `Fetch/Decode`、8 个黄色 ALU 与 8 宽 `Execution Context`）——**每个核心每时钟周期从一条指令流中执行一条 8 宽 SIMD 指令**（executes one 8-wide SIMD instruction per clock from an instruction stream on **each** core）。左侧 `forall` 源代码无需任何改动即可映射至该架构。

### Slide 78 · 复习第 7 步：四个 SIMD 多线程核心
![Slide 78：四核多线程 SIMD 处理器通过每核两套执行上下文隐藏内存读写长延迟](/assets/slides/03_basicarch/slide-78.jpg)

- **关键观察**：内存操作具有非常长的延迟（Observation: memory operations have very long latency）——左侧红圈在 `forall` 代码中明确标出了两处访存热点：
  - `x[i]` $\to$ **内存加载**（Memory load）；
  - `result[i]` $\to$ **内存存储**（Memory store）。
- **解决方案**：通过执行其他迭代的算术指令，来**隐藏**为当前迭代加载数据的访存延迟（Solution: hide latency of loading data for one iteration by executing arithmetic instructions from other iterations）。
- **硬件形态**：**多线程 SIMD 四核处理器**（右侧 4 颗核心，每核配备 **2 套** `Execution Context`）——**每个核心每时钟周期从其中一条指令流执行一条 SIMD 指令，但在遭遇停顿时可以立即切换去处理另一条指令流**（executes one SIMD instruction per clock from one instruction stream on **each** core. But can switch to processing the other instruction stream when faced with a stall）。

### Slide 79 · 复习第 8 步：四个超标量 + SIMD + 多线程核心
![Slide 79：整合超标量、8 宽 SIMD 与二路硬件多线程的四核处理器微架构总览](/assets/slides/03_basicarch/slide-79.jpg)

本页将核内与核间全部并行机制融会贯通，构建出完整的**多线程、超标量、SIMD 四核处理器**：

- **单核内部构成**（图中 4 颗核心结构对称一致）：
  - **2 套取指/译码前端**（`Fetch/Decode` × 2）；
  - **2 类执行单元**：1 个标量执行单元（`Exec 1`）+ 1 个 8 宽向量执行单元（`SIMD Exec 2`，含 8 个黄色 ALU）；
  - **2 套硬件线程执行上下文**（`Execution Context` × 2）。
- **执行能力概括**：**每个核心每时钟周期可从一条指令流中最多执行两条指令**（本例中为一条 SIMD 指令加一条标量指令）；**当该指令流遇到停顿时，处理器可切换去执行另一条指令流**（executes up to two instructions per clock from one instruction stream on **each** core — in this example: one SIMD instruction + one scalar instruction. Processor can switch to execute the other instruction stream when faced with stall）。

### Slide 80 · 全景串联：现代四核芯片完整体系结构
![Slide 80：连接四核处理器、私有 L1 与 L2 缓存、片上互联、共享 L3 缓存与内存控制器的完整芯片框图](/assets/slides/03_basicarch/slide-80.jpg)

将前页的 4 颗计算核心接入完整的存储层次与片上互联，便拼合出一部现代通用多核处理器的完整蓝图：

- **总体规格**：**4 个核心，每核二路多线程**（芯片上最多同时活跃 8 个硬件线程），**每核每时钟周期最多发射两条指令**（其中一条为 8 宽 SIMD 指令）（Four cores, two-way multi-threading per core, max eight threads active on chip at once, up to two instructions per clock per core, one of those instructions is 8-wide SIMD）。
- **芯片内部完整拓扑**（虚线框界定单颗处理器芯片边界）：
  1. **4 颗核心并排布局**：每颗核心自上而下依次包含双 `Fetch/Decode`、`Exec 1` + `SIMD Exec 2`、双 `Execution Context`，以及核心私有的 **L1 Cache** 与 **L2 Cache**；
  2. **片上互联网络**（On-chip interconnect，粗黑色总线）：将全部 4 颗核心的 L2 缓存与芯片底部的共享模块紧密相连；
  3. **共享末级缓存与片外访存接口**：下方左侧为四核共享的 **L3 Cache**，右侧为**内存控制器**（Memory Controller），通过向下的**内存总线**（Memory Bus）连接至片外 **DRAM** 主存。

### Slide 81 · 课末思考实验：操作系统线程调度与硬件上下文映射
![Slide 81：双核四上下文超标量 SIMD 处理器上的 pthreads 线程映射与操作系统调度思考题](/assets/slides/03_basicarch/slide-81.jpg)

- **实验场景**：
  - 你编写了一个 C 语言应用程序，派生出**两个** `pthreads` 线程；
  - 该程序运行在右下方所示的处理器上：**2 个核心、每核 2 套执行上下文（共 4 个硬件执行上下文）、每核每周期最多发射两条指令（其中一条为 8 宽 SIMD 指令）**（注：原图英文笔误漏写了 `two`，写成了 `up to instructions per clock`）。
- **思考题 1**：究竟由“谁”负责将你的 `pthreads` 映射到处理器的线程执行上下文上？
  - **答案**（原幻灯片红字揭晓）：**操作系统**（the operating system）。
- **思考题 2**：如果你是操作系统，你会如何把这**两个**线程分配到这**四个**可用的硬件执行上下文中？
  - **解析思路**：应当将两个线程**分别分配到两颗不同的物理核心上**（每核各占 1 个上下文），而不是挤在同一颗核心的两个上下文里。这样每个线程都能独享一颗核心的全部取指/译码、标量与 SIMD 执行单元以及私有 L1/L2 缓存，彻底避免无谓的核内资源争抢。
- **思考题 3**：如果你的 C 程序派生了**五个** `pthreads` 线程，你又会如何把它们分配到这四个执行上下文上？
  - **解析思路**：由于芯片上总共只有 4 套硬件执行上下文，无法在同一瞬间物理驻留 5 个线程，操作系统必须通过**时间片轮转（time-slicing）与操作系统级上下文切换**，把 5 个软件线程多路复用到 4 个硬件上下文上轮流运行（每次换出都需要把线程寄存器状态保存回内存，开销远高于硬件多线程的零周期切换）。
