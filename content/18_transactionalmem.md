本讲（CMU 15-418 / 15-618 Fall 2026 Lecture 18，部分幻灯片源自斯坦福大学 Christos Kozyrakis 教授及 Austen McDonald）系统探讨**事务内存（Transactional Memory, TM）**的编程抽象、核心语义、实现设计空间以及软件与硬件落地机制。课程承接第 16 讲的底层硬件原子操作与锁原语、第 17 讲的细粒度锁与无锁数据结构，将同步抽象提升至声明式的 `atomic` 代码块层级，并深入剖析数据版本管理（Eager vs. Lazy）、冲突检测策略（Pessimistic vs. Optimistic）、软件事务内存（STM，如 TL2 与 TinySTM）以及基于缓存一致性协议的硬件事务内存（HTM 与 Intel TSX）。

## 1. 提升同步的抽象层次（Slides 2–3）

### 1.1 从底层原子指令到事务内存

在并行系统的同步演进路线中，我们经历了三个递进的抽象层次：

1. **机器级原子操作（Machine-Level Atomic Operations）**：硬件提供的单地址原子原语，包括 Fetch-and-Op、Test-and-Set、Compare-and-Swap（CAS）以及 Load-Linked / Store-Conditional（LL/SC）。
2. **软件同步原语（Software Synchronization Primitives）**：利用上述原子操作在软件层构建锁（Locks）与屏障（Barriers）。正如前两讲所揭示的，直接使用锁与屏障编写完全正确的并发程序极具挑战性——程序员极易引入破坏原子性（Atomicity Violations）或引发死锁（Deadlock）的缺陷。
3. **事务内存（Transactional Memory, TM）**：进一步提升同步的抽象层级，允许程序员直接声明某段内存访问序列必须以原子且隔离的方式执行，而由底层运行时系统或硬件自动完成并发控制。

### 1.2 本讲核心学习目标

学完本讲后，应当掌握以下四个方面的核心内容：

- **事务的定义**：什么是内存事务（Memory Transaction）及其语义保证；
- **语义差异**：`atomic` 代码块与 `lock()` / `unlock()` 原语在语义上的本质区别；
- **TM 实现的基本设计空间**：数据版本管理策略（Data Versioning Policy）、冲突检测策略（Conflict Detection Policy）与检测粒度（Granularity of Detection）；
- **硬件事务内存（HTM）实现原理**：如何将缓存（Cache）与多核缓存一致性协议（Cache Coherence Protocol）扩展为支持事务执行与冲突中止的硬件机制。

---

## 2. 事务编程抽象与核心语义（Slides 4–9）

### 2.1 回顾：通过锁保证原子性 vs. 使用事务编程

考虑银行账户存款操作 `deposit`：它本质上是一个读-改-写（Read-Modify-Write）序列，需要相对于同一账户上的其他银行操作保持原子性。

使用显式锁（Lock）时，程序员通过互斥访问（Mutual Exclusion）来间接保证更新的原子性：

```cpp
void deposit(Acct account, int amount)
{
    lock(account.lock);
    int tmp = bank.get(account);
    tmp += amount;
    bank.put(account, tmp);
    unlock(account.lock);
}
```

而在事务编程模型下，程序员只需使用 `atomic` 块包裹该逻辑：

```cpp
void deposit(Acct account, int amount)
{
    atomic {
        int tmp = bank.get(account);
        tmp += amount;
        bank.put(account, tmp);
    }
}
```

**声明式构造（Declarative Construct）的关键特征**：

- 程序员只需声明**做什么（What to do）**——维持该代码块的原子性，而不必指定**如何做（How to do it）**；
- 无需显式声明、获取或释放锁；
- 底层系统按需实现同步以确保原子性：系统**可以**简单地用一把全局锁来实现 `atomic { }`，但本讲重点讨论的现代 TM 实现采用**乐观并发（Optimistic Concurrency）**策略——仅在发生真实数据争用（读-写冲突 R-W 或写-写冲突 W-W）时才串行化事务。

### 2.2 声明式抽象与命令式抽象对比

在并行编程体系中，声明式（Declarative）与命令式（Imperative）的分野同时体现在任务并行与同步两个维度：

| 维度 | 声明式抽象（Declarative：定义 What） | 命令式抽象（Imperative：指定 How） |
| :--- | :--- | :--- |
| **任务并行** | “并行执行这 1000 个相互独立的任务。” | “派生 $N$ 个工作线程，通过从共享任务队列中取出任务来分配工作。” |
| **同步控制** | “以原子方式执行这一组操作（`atomic { ... }`）。” | “获取锁，执行操作，释放锁（`lock(); ...; unlock();`）。” |

### 2.3 内存事务的核心语义（ACI 与可串行化）

受数据库事务（Database Transactions）的启发，**内存事务（Memory Transaction）**被定义为一段**原子且隔离的内存访问序列（An atomic and isolated sequence of memory accesses）**。其核心语义包含以下属性（对比数据库的 ACID，内存事务不强调持久性 Durability）：

1. **原子性（Atomicity，全有或全无 / All or Nothing）**：
   - 当事务**提交（Commit）**时，事务内的所有内存写入同时生效；
   - 当事务**中止（Abort）**时，没有任何写入看起来生效（仿佛该事务从未执行过）。
2. **隔离性（Isolation）**：
   - 在事务提交之前，其他任何处理器/线程都无法观测到该事务的中间写入结果。
3. **可串行化 / 一致性（Serializability / Consistency）**：
   - 所有已提交事务的执行效果，等价于它们按照某一个全局单一的串行顺序依次提交；
   - 但事务语义本身**不保证**具体的提交先后次序。
4. **持久性（Durability）**：
   - 在数据库中意味着提交后的修改持久化到非易失存储；在面向易失主存的事务内存（TM）中，这一属性通常**并不严格成立**（即 TM 主要保障 ACI 语义）。

换言之，在支持缓存一致性的多核系统中，硬件为**单个内存地址**维护了一致性语义；而事务内存期望将这些属性推广到事务内的**一组读集合与写集合**之上：

```text
Transaction:
  Reads:  X, Y, Z
  Writes: A, X
```

对于其他处理器而言，该事务的所有内存访问要么全部可见，要么全部不可见（在逻辑上仿佛在同一时刻瞬间完成）。

### 2.4 LL/SC：轻量级硬件事务内存的雏形

回顾第 16 讲的**加载链接 / 条件存储（Load-Linked, Store-Conditional, LL/SC）**，它本质上可视为**单地址轻量级版本的事务内存**：

- 它不是像 Compare-and-Swap 那样的单条原子指令，而是一对配对指令：
  - `load_linked(x)`：从地址 `x` 加载值，并开始监视该地址；
  - `store_conditional(x, value)`：仅当自配对的 `LL` 以来地址 `x` 未被其他处理器写入时，才将 `value` 写入 `x` 并返回成功，否则失败。
- ARM 架构中的对应指令为 `LDREX` 与 `STREX`。
- **架构思考**：在支持缓存一致性的处理器上，LL/SC 只需在本地缓存或链路寄存器中记录所监控的缓存行地址，当监听到针对该地址的外部失效消息（Invalidation）或发生上下文切换时清除链路标志即可。这正是后文硬件事务内存（HTM）将监控范围从“单缓存行”扩展到“多缓存行读/写集合”的直接思想前身。

---

## 3. 事务内存的动机与语义辨析（Slides 10–30）

### 3.1 并发树更新：细粒度锁 vs. 事务（Slides 11–21）

考虑一棵包含 4 个节点（节点 1 为根，节点 2 为其子节点，节点 3 与节点 4 为节点 2 的两个叶子节点）的树结构。两个线程的目标是以线程安全的方式分别修改节点 3 和节点 4。

```text
        [1]
        /
      [2]
      / \
    [3] [4]
```

**方案一：细粒度手递手锁（Hand-over-Hand Locking / Lock Coupling）**

- 线程 A 欲修改节点 3，必须沿路径依次加锁：`lock(1)` → `lock(2)` → `unlock(1)` → `lock(3)` → `unlock(2)` → 修改节点 3 → `unlock(3)`。
- 尽管节点 3 与节点 4 最终并不冲突，但在线程 A 遍历并持有节点 1 和节点 2 的锁期间，意欲修改节点 4 的线程 B 会在根节点 1 或中间节点 2 处被阻塞。**锁机制因保守互斥而抑制了潜在并发性**。

**方案二：事务执行（Transactions）**

- **场景 1（无冲突并发，Slides 18–20）**：
  - 事务 A：`READ: {1, 2, 3}`，`WRITE: {3}`；
  - 事务 B：`READ: {1, 2, 4}`，`WRITE: {4}`。
  - 两个事务的读集合虽然在节点 1 和节点 2 上重叠，但没有任何事务写入其他事务访问过的节点——即**不存在读-写（R-W）冲突或写-写（W-W）冲突**。因此事务 A 与事务 B 可以完全并发执行并同时提交。
- **场景 2（真实冲突串行化，Slide 21）**：
  - 事务 A：`READ: {1, 2, 3}`，`WRITE: {3}`；
  - 事务 B：`READ: {1, 2, 3}`，`WRITE: {3}`。
  - 两者均修改节点 3，存在真实的 R-W / W-W 冲突，系统自动将其串行化执行。

### 3.2 性能对比：粗粒度锁、细粒度锁与硬件 TM（Slide 22）

在 1 至 16 核处理器规模上，针对**平衡树（Balanced Tree）**与**哈希表（HashMap）**两类典型并发数据结构，对比粗粒度锁（Coarse Locks）、细粒度锁（Fine Locks）与斯坦福 **TCC**（一种硬件实现的事务内存系统）的执行时间（Execution Time）：

- **粗粒度锁（Coarse Locks）**：随着处理器核数从 1 增至 16，锁争用导致执行时间急剧恶化，无法获得多核加速。
- **细粒度锁（Fine Locks）**：通过降低争用粒度大幅缩短了执行时间，具备良好的多核扩展性，但编程复杂度极高。
- **硬件事务内存（TCC）**：程序员仅使用与粗粒度锁同样简洁的 `atomic` 语法，却在平衡树与哈希表上均取得了媲美（甚至在部分核数下优于）手工调优细粒度锁的性能扩展表现。

### 3.3 故障原子性（Failure Atomicity，Slides 23–24）

当临界区内发生运行时异常时，锁与事务在错误恢复复杂度上存在天壤之别。

**基于锁的异常处理（极易出错）**：

```java
void transfer(A, B, amount) {
    synchronized(bank)
    {
        try {
            withdraw(A, amount);
            deposit(B, amount);
        }
        catch(exception1) { /* undo code 1 */ }
        catch(exception2) { /* undo code 2 */ }
        ...
    }
}
```

- 程序员必须针对每种异常手工编写回滚（Undo）代码，并精确追踪需要撤销的状态及撤销方式；
- 部分副作用可能已经对外可见；
- 若出现未捕获的异常路径，持有锁的线程退出可能导致系统永久死锁（Lock Leak）。

**基于事务的异常处理（自动回滚）**：

```java
void transfer(A, B, amount)
{
    atomic {
        withdraw(A, amount);
        deposit(B, amount);
    }
}
```

- 底层系统接管所有未由程序员显式捕获的异常；
- 一旦发生异常，事务被自动中止（Abort）且所有内存修改被自动回滚；
- 依据事务的“全有或全无”语义，不会向其他线程暴露任何部分更新，也不会出现故障线程遗留未释放锁的问题。

### 3.4 可组合性（Composability，Slides 25–26）

模块化软件工程要求两个各自线程安全的函数 `withdraw` 与 `deposit` 能够安全地组合为更高层的原子操作 `transfer`。

**基于锁的组合困境**：

```java
void transfer(A, B, amount)
{
    synchronized(A) {
        synchronized(B) {
            withdraw(A, amount);
            deposit(B, amount);
        }
    }
}
```

当两个线程同时反向转账时：

```java
// Thread 0:
transfer(x, y, 100);

// Thread 1:
transfer(y, x, 100);
// -> DEADLOCK!
```

- 正确组合基于锁的模块需要全系统统一的加锁顺序约定（System-wide Lock Ordering），这破坏了软件模块化封装；
- 程序员陷入两难境地（Kayvon 的名言：“caught between an extra lock and a hard (to implement) place”）：粗粒度锁性能低下，细粒度锁虽性能好但极易死锁。

**基于事务的优雅组合**：

```java
void transfer(A, B, amount) {
    atomic {
        withdraw(A, amount);
        deposit(B, amount);
    }
}
```

- 程序员只需声明全局意图（使 `transfer` 原子执行），无需了解 `withdraw` 与 `deposit` 内部的并发实现细节；
- 外层 `transfer` 事务自动 subsumes（囊括/吸收）`withdraw` 与 `deposit` 内部的嵌套事务，由**最外层事务定义原子性边界**；
- 系统自动处理并发与串行化：对 `transfer(x, y, 100)` 与 `transfer(y, x, 100)` 自动串行化且无死锁，而对互不相交的 `transfer(A, B, 100)` 与 `transfer(C, D, 200)` 自动并发执行。

### 3.5 事务内存的核心优势与愿景（Slide 27）

![Slide 27：事务内存的四大核心优势——易用性、媲美细粒度锁的性能与可移植性、故障原子性恢复以及模块化可组合性](/assets/images/18_transactionalmem_s27.png)

概括而言，事务内存的核心承诺（Promise）体现在四个方面：

1. **易于使用的同步构造**：并发同步极难写对；程序员只需声明原子性需求，由系统高效实现；其易用性堪比粗粒度锁。
2. **通常具备媲美细粒度锁的性能**：
   - 自动提供读-读并发（Read-Read Concurrency）与细粒度并发；
   - **性能可移植性（Performance Portability）**：为 4 核 CPU 手工设计的锁方案在 64 核 CPU 上往往不再最优，而 TM 由底层动态适应并发度；
   - **生产力论据**：事务内存的系统支持有望以 **10% 的开发时间**获取专家级细粒度锁编程 **90% 的性能收益**。
3. **故障原子性与恢复**：线程异常时不会遗失锁，故障恢复退化为统一的“事务中止 + 重试”。
4. **可组合性**：支持软件模块的安全、可扩展组合。

### 3.6 关键辨析：`atomic { } ≠ lock() + unlock()`（Slides 28–30）

必须透彻理解 `atomic` 与 `lock/unlock` 在语义上的本质区别：

- **`atomic`**：高层原子性声明，**不规定**底层如何实现原子性；
- **`lock`**：底层阻塞式互斥原语，**本身并不提供**原子性或隔离性（例如未加锁的线程仍可直接读写受保护数据）。

需要牢记两条边界约束：

1. **不能将所有锁的使用直接替换为 `atomic`**：锁除了用于实现原子块外，还常被用于条件等待、线程间信号握手等超越单纯原子性的场景。
   - **反例（Slide 29）**：考虑以下两段代码：

```cpp
// Thread 1
synchronized(lock1)
{
    ...
    flagA = true;
    while (flagB == 0);
    ...
}

// Thread 2
synchronized(lock2)
{
    ...
    flagB = true;
    while (flagA == 0);
    ...
}
```

   在原 `synchronized` 版本中，`lock1` 与 `lock2` 是两把不同的锁，两线程可并发进入临界区，各自写 `flagA` / `flagB` 后相互可见并跳出 `while` 循环。但如果简单将 `synchronized` 替换为 `atomic`，由于**隔离性（Isolation）**要求未提交事务的写入对其他事务不可见，线程 1 永远看不到线程 2 未提交的 `flagB = true`，线程 2 也永远看不到线程 1 未提交的 `flagA = true`，程序立即陷入死锁/活锁！

2. **使用 `atomic` 仍可能发生程序员引入的原子性违背（Atomicity Violation，Slide 30）**：
   尽管 `atomic` 消除了大量底层数据竞争，但如果程序员错误地将逻辑上应当原子的操作序列拆分为两个独立的 `atomic` 块，仍会产生竞态漏洞：

```cpp
// Thread 1
atomic
{
    ...
    ptr = A;
    ...
}
atomic
{
    B = ptr->field; // 可能在两个 atomic 块之间被 Thread 2 置空！
}

// Thread 2
atomic
{
    ...
    ptr = NULL;
}
```

   此处 Thread 2 合法地插队执行于 Thread 1 的两个原子块之间，导致 Thread 1 解引用空指针 `ptr`。

---

## 4. 事务内存的实现基础与设计空间（Slides 31–45）

要同时保障原子性、隔离性且不牺牲并发度，任何 TM 实现（无论是硬件 HTM、软件 STM，还是硬件加速的混合式 Hybrid TM）都必须解决两大核心问题：

1. **数据版本管理（Data Versioning）**：决定如何同时保存未提交的新版本与已提交的旧版本，以**支持事务中止回滚（ALLOWS transaction to abort）**；
2. **冲突检测与解决（Conflict Detection and Resolution）**：决定何时发现事务间的数据冲突以及如何裁决，即**何时中止（WHEN to abort）**。

### 4.1 数据版本管理：Eager vs. Lazy Versioning（Slides 34–37）

![Slide 37：数据版本管理策略对比——急切版本管理（基于 Undo Log）与惰性版本管理（基于 Write Buffer）的设计哲学与优缺点](/assets/images/18_transactionalmem_s37.png)

#### 1. 急切版本管理（Eager Versioning，基于撤销日志 Undo-Log）

**设计哲学**：“立即写入主存，寄希望于事务不会中止（仅在不得不中止时再处理回滚）。”

其执行流程（Slide 35，初始内存 `X: 10`）如下：

- **Begin Transaction**：内存 `X: 10`，Undo Log 为空。
- **Write `x <- 15`**：先将旧值 `X: 10` 记录到 Undo Log，再**直接覆盖**内存位置使内存更新为 `X: 15`。
- **Commit Transaction**：新值已在内存中就位，只需丢弃 Undo Log 即可完成提交。
- **Abort Transaction**：扫描 Undo Log，将旧值 `X: 10` 逐一写回内存以恢复状态。

**优缺点**：
- **优点**：提交极快（数据已直接落入内存）；
- **缺点**：每次写操作产生记录 Undo Log 的额外开销；中止代价高（必须回放日志恢复内存）；存在**容错隐患**（若线程在事务中途崩溃，内存中已残留未提交的脏数据）。

#### 2. 惰性版本管理（Lazy Versioning，基于写缓冲区 Write-Buffer）

**设计哲学**：“不到万不得已（提交时刻），绝不修改真实内存。”

其执行流程（Slide 36，初始内存 `X: 10`）如下：

- **Begin Transaction**：内存 `X: 10`，Write Buffer 为空。
- **Write `x <- 15`**：真实内存保持 `X: 10` 不变，将新值 `X: 15` 缓冲记录在事务私有的 Write Buffer 中。
- **Commit Transaction**：将 Write Buffer 中的所有更新批量刷写（Flush）到真实内存，使其变为 `X: 15`。
- **Abort Transaction**：真实内存从未被污染，只需清空 Write Buffer 即可瞬间完成中止。

**优缺点**：
- **优点**：中止极快（仅清空缓冲区）；无中途崩溃污染内存的容错问题；
- **缺点**：提交较慢（需将写缓冲区数据刷入内存）；事务内后续读操作需先查询本地写缓冲区（Read-Your-Own-Writes 转发开销）。

### 4.2 冲突检测：Pessimistic vs. Optimistic Detection（Slides 38–43）

系统必须追踪每个活跃事务的**读集合（Read-Set，事务内读取的地址集合）**与**写集合（Write-Set，事务内写入的地址集合）**，以检测两类数据冲突：

- **读-写冲突（Read-Write Conflict）**：事务 A 读取地址 `X`，而处于挂起（Pending）状态的事务 B 写入了地址 `X`（或反之，写-读冲突）；
- **写-写冲突（Write-Write Conflict）**：两个挂起事务 A 与 B 均写入了地址 `X`。

#### 1. 悲观冲突检测（Pessimistic / Eager Detection，Slides 39–40）

**设计哲学**：“怀疑冲突随时可能发生，因此在每次 Load 或 Store 时都立即检查；如果注定要回滚，不如尽早行动以减少无效计算。”

- 在硬件实现中，每次访存通过缓存一致性动作实时检查冲突；
- 一旦检测到冲突，由**争用管理器（Contention Manager）**依据优先级策略决定令某一方**停顿（Stall）**还是**中止（Abort）**。

![Slide 40：悲观冲突检测的四种典型时序场景（假设采用“写者优先”的激进争用管理器）：Case 1 无冲突提交、Case 2 早检测并停顿、Case 3 写冲突中止、Case 4 写-写互搏导致活锁无进展](/assets/images/18_transactionalmem_s40.png)

结合上图（Slide 40，假设对写操作采用激进的“写者获胜 / Writer Wins”争用管理器），四种典型时序如下：

- **Case 1（成功）**：`T0` 读 `A`、写 `C`，`T1` 写 `B`。读写集合互不相交，每次检查均通过，双双提交。
- **Case 2（早检测并停顿）**：`T0` 先写 `A`，随后 `T1` 尝试读 `A`。`T1` 在读检查时发现 `A` 位于 `T0` 的写集合中，于是 `T1` **停顿（Stall）**等待 `T0` 提交后再恢复读 `A` 并成功提交——避免了一次中止重算。
- **Case 3（中止）**：`T0` 先读 `A`，随后 `T1` 写 `A`。由于采用“写者优先”策略，`T1` 的写检查强制 `T0` **中止并重启（Restart）**；重启后 `T0` 再次尝试读 `A` 时触发 Case 2 而停顿，直至 `T1` 提交后 `T0` 才完成提交。
- **Case 4（无进展 / 活锁 Livelock）**：`T0` 写 `A`，随后 `T1` 也写 `A` 迫使 `T0` 重启；`T0` 重启后再写 `A` 又迫使 `T1` 重启；如此往复导致**活锁（No Progress）**。工程上必须引入退避机制（如随机指数退避）或时间戳优先级（老事务优先）来打破对称活锁。

#### 2. 乐观冲突检测（Optimistic / Lazy / Commit-Time Detection，Slides 41–42）

**设计哲学**：“乐观地假设一切顺利，直到事务尝试提交（Commit）时再统一清算所有冲突。”

- 在硬件中，事务提交时通过缓存一致性动作验证写集合，为写集合中的所有缓存行获取独占访问权（Exclusive Access）；
- 发生冲突时，赋予**正在提交的事务（Committing Transaction）**更高优先级，令其他冲突事务稍后中止；若多个事务同时提交冲突，则由争用管理器裁决优先级；
- **混合策略**：许多 STM 系统将二者结合——对**读操作采用乐观检测**，对**写操作采用悲观检测**。

对应上述四种场景，乐观检测（Slide 42）展现出截然不同的行为：

- **Case 1（成功）**：`T0` 读 `A`、写 `C`，`T1` 写 `B`；提交验证均无冲突，双双成功提交。
- **Case 2（中止）**：`T0` 写 `A`，`T1` 读 `A`；`T0` 先到达提交点并成功提交，其写入使 `T1` 的读集合失效；`T1` 在提交验证时发现冲突而中止重启，重新读 `A` 后成功提交。
- **Case 3（无中止双双成功！）**：`T0` 读 `A`，随后 `T1` 写 `A`；但在 `T1` 提交之前，`T0` 已经抢先完成提交！此时 `T0` 读到的旧值 `A` 与串行顺序 $T_0 \to T_1$ 完全一致，**两个事务均无需中止**（相比悲观检测 Case 3 消除了不必要的中止）。
- **Case 4（保证前向进展 / Forward Progress）**：`T0` 与 `T1` 均执行 `rd A; wr A`；先到达提交点的 `T0` 直接获胜提交，仅 `T1` 中止重启并在下一轮顺利提交——因为冲突只由**真正成功提交的事务**触发，系统天然保证了前向进展，不会发生 Case 4 中的相互活锁！

#### 3. 悲观检测 vs. 乐观检测权衡总结（Slide 43）

| 维度 | 悲观冲突检测（Pessimistic / Eager） | 乐观冲突检测（Optimistic / Lazy / Commit） |
| :--- | :--- | :--- |
| **核心优势** | 尽早发现冲突（减少无效工作量）；可将部分中止转化为停顿（Stall） | 天然具备前向进展保证（无活锁）；支持批量通信与批量冲突检测 |
| **核心劣势** | 缺乏前向进展保证（易活锁）；在部分场景（如 Case 3）产生更多中止；每次 Load/Store 均有细粒度通信；冲突检测位于访存关键路径上 | 冲突发现较晚（浪费更多已执行的计算）；仍可能出现公平性问题（长事务易被短事务反复饿死） |

### 4.3 冲突检测粒度（Conflict Detection Granularity，Slide 44）

检测读写集合重叠的粒度直接决定了伪共享（False Sharing）概率与元数据开销之间的折衷：

- **对象粒度（Object Granularity，软件 STM 常用）**：
  - 优点：元数据时空开销低；贴近程序员的对象语义推理；
  - 缺点：对大型对象（如数组）易产生严重伪共享。
- **机器字粒度（Machine Word Granularity）**：
  - 优点：最大程度减少伪共享；
  - 缺点：元数据追踪的时间与空间开销显著增大。
- **缓存行粒度（Cache-Line Granularity，硬件 HTM 常用）**：
  - 优点：在对象粒度与机器字粒度之间取得天然的硬件折衷（与一致性协议对齐）。
- **混合粒度**：结合两者之长，例如对数组采用字粒度，而对普通数据结构采用对象粒度。

### 4.4 TM 实现设计空间与典型 STM 系统（Slide 45）

将“数据版本管理”与“冲突检测时机”正交组合，构成事务内存的实现空间：

| 实现形态 | 版本管理 + 冲突检测组合 | 代表系统 |
| :--- | :--- | :--- |
| **硬件 TM（HTM）** | Lazy + Optimistic | Stanford TCC |
| **硬件 TM（HTM）** | Lazy + Pessimistic | MIT LTM、Intel VTM |
| **硬件 TM（HTM）** | Eager + Pessimistic | Wisconsin LogTM |
| **硬件 TM（HTM）** | Eager + Optimistic | **不切实际（Not practical）**（未提交写直接污染内存，若不急切检测冲突将破坏隔离性） |
| **软件 TM（STM）** | Lazy + Optimistic（读/写） | **Sun TL2** |
| **软件 TM（STM）** | Lazy + Optimistic（读）/ Pessimistic（写） | MS OSTM |
| **软件 TM（STM）** | Eager + Optimistic（读）/ Pessimistic（写） | Intel STM |
| **软件 TM（STM）** | Eager + Pessimistic（读/写） | Intel STM |

#### 典型 STM 实现机制补充：TL2 与 TinySTM

针对上表中极具代表性的两类时间基准软件事务内存（Time-Based STM）：

1. **Sun TL2（Transactional Locking II，Lazy 版本 + Optimistic 读/写）**：
   - 维护一个**全局版本时钟（Global Version Clock, GVC）**与一张将内存地址哈希映射至**带版本号写锁（Versioned Write-Lock）**的锁表。
   - **事务开始**：读取 `rv = GVC` 作为本事务的读快照版本号。
   - **事务读（`tx_read(addr)`）**：若地址在本地写缓冲中则直接返回新值；否则读取内存值并检查对应锁条目——若该锁当前被其他事务持有，或其版本号 $> \text{rv}$，则立即中止（确保事务永远不会观察到不一致的半更新快照，即满足 **Opacity** 特性），否则将地址加入读集合。
   - **事务写（`tx_write(addr, val)`）**：仅记录到本地写缓冲区（Lazy Versioning），不修改共享内存。
   - **事务提交**：① 按确定顺序获取写集合中所有地址的写锁（若失败则中止）；② 原子递增全局时钟 `wv = fetch_and_inc(GVC)`；③ 若 `wv != rv + 1`，重新验证读集合中所有地址的锁未被占用且版本号 $\le \text{rv}$；④ 将写缓冲刷写回共享内存，并用新版本号 `wv` 释放所有写锁。
2. **TinySTM（支持 Encounter-Time Locking / 写悲观 + 读乐观的工业级 STM）**：
   - 同样基于全局时钟与版本化锁表，但默认采用**遇到即加锁（Encounter-Time Locking, ETL）**策略（对应写悲观检测），并支持写透（Write-Through / Eager Undo-Log）与写回（Write-Back / Lazy Write-Buffer）两种模式；
   - 在写操作发生时立即尝试获取目标地址的写锁，从而尽早发现 W-W 与 R-W 冲突；在读操作时支持时钟扩展（Snapshot Extension）优化，降低假阳性中止率。

最优的 TM 设计组合目前仍是开放研究问题，针对纯硬件（HW）、纯软件（SW）及混合式（Hybrid）系统往往存在不同的最优点。

---

## 5. 硬件事务内存（HTM）微架构与实现（Slides 46–55）

硬件事务内存的核心洞察在于：**多核处理器已经拥有私有缓存（用于保存版本化数据）和缓存一致性协议（用于跨核监听地址访问冲突）**。HTM 正是复用了这两大现有微架构设施。

### 5.1 缓存扩展与一致性冲突检测（Slides 46–47）

![Slide 47：硬件事务内存（HTM）的缓存行布局（MESI 状态位、Tag 与按字粒度的 R/W 位）以及基于缓存一致性请求的 R-W、W-R 与 W-W 冲突检测规则](/assets/images/18_transactionalmem_s47.png)

HTM 所需的三大硬件支柱：

1. **寄存器检查点（Register Checkpoint）**：事务开始时必须保存架构寄存器上下文，以便在事务中止时瞬间恢复执行现场。
2. **缓存数据版本管理**：
   - 在缓存中缓冲写缓冲区（Lazy）或撤销日志（Eager，需额外的第二次缓存写入保存 Undo Log）；
   - 为缓存行增设 **R 位（Read Bit，Load 时置位）**与 **W 位（Write Bit，Store 时置位）**，分别标记读集合与写集合成员；
   - R/W 位可按**字粒度（Word Granularity，如 Slide 47 所示）**或**缓存行粒度（Cache-Line Granularity）**配置；
   - 在事务提交或中止时，硬件通过**批量清零（Gang-Clear）**电路在单周期内重置所有 R/W 位。
3. **基于缓存一致性协议的冲突检测**（同时兼容监听式 Snooping 与目录式 Directory 协议）：
   - 监听到来自远端核对本地 **`W` 置位字/行**的**共享请求（Shared Request / `BusRd`）** $\implies$ **读-写（R-W）冲突**；
   - 监听到来自远端核对本地 **`R` 置位字/行**的**独占/写意图请求（Exclusive / Intent-to-Write Request / `BusRdX` 或 `Upgrade`）** $\implies$ **写-读（W-R）冲突**；
   - 监听到来自远端核对本地 **`W` 置位字/行**的**独占/写意图请求** $\implies$ **写-写（W-W）冲突**。

### 5.2 惰性-乐观 HTM 逐步执行推演（Slides 48–55）

下面追踪一个典型的 **Lazy-Optimistic HTM**（注：区别于 Intel TSX）如何执行如下事务序列：

```text
Xbegin
Load  A
Load  B
Store C <= 5
Xcommit
```

**微架构扩展（Slides 48–49）**：
- **CPU 侧**：增加寄存器检查点（多数现代乱序 CPU 已有分支推测恢复机制）与 TM 状态寄存器（记录事务状态、中止处理函数指针等）；
- **Cache 侧**：每个缓存行表项扩充为 `[Tag | Data | V | R | W]`。假设初始状态下缓存中已有一条有效行 `C: 9`（`V=1, R=0, W=0`）。

**逐步执行过程**：

1. **`Xbegin`（Slide 50）**：初始化 CPU 与缓存中的 TM 状态，拍下寄存器检查点。此时所有行的 `R=0, W=0`。
2. **`Load A`（Slide 51）**：触发缓存缺失，从一致性内存系统读入 `A: 33`，填入缓存并标记 `V=1, R=1, W=0`（加入读集合）。
3. **`Load B`（Slide 52）**：触发缓存缺失，读入 `B`，标记 `V=1, R=1, W=0`（加入读集合）。
4. **`Store C <= 5`（Slide 53）**：若缺失则先加载缓存行；将推测新值 `5` 写入缓存并标记 `W=1`（加入写集合）。**关键细节**：由于采用乐观检测，此刻**并不发起**获取独占状态（`BusRdX` / Exclusive）的一致性请求，从而避免过早通知或中止其他核心。
5. **成功路径 —— `Xcommit` 快速两阶段提交（Slide 54）**：
   - **Phase 1（Validate 验证阶段）**：为写集合中的所有缓存行发起独占升级请求（如 `upgradeX C`），使其转换为独占脏状态（Exclusive-Dirty / `M` 态）；
   - **Phase 2（Commit 提交阶段）**：硬件批量清零（Gang-Reset）所有 `R` 位与 `W` 位，写集合中的数据即刻原子地转正为常规的有效脏缓存行！
6. **冲突路径 —— 检测与中止（Slide 55）**：
   - 假设在本地事务尚未提交前，另一远端核心提交了一个写入 `A` 与 `D` 的事务，总线/互连上传来一致性请求 `upgradeX D` 与 `upgradeX A`；
   - 本地缓存用地址检索 `R/W` 位：`upgradeX D` 未命中读/写集合（忽略，✓）；`upgradeX A` 命中本地 `A` 且其 `R=1`（检测到写-读冲突，✗！）；
   - **快速中止（Abort）**：将写集合中的推测缓存行（如 `C`）直接置为无效（Invalidate，丢弃未提交的 `5`，主存/L2 中仍完好保留旧值 `9`），批量清零所有 `R` 与 `W` 位，并从寄存器检查点恢复 CPU 执行上下文。

---

## 6. 商用硬件事务内存：Intel TSX 实战与性能特征（Slides 56–60）

### 6.1 Intel Haswell 的受限事务内存（RTM）

Intel 自 Haswell 架构起引入了 **TSX（Transactional Synchronization Extensions）**，其中的 **RTM（Restricted Transactional Memory）** 提供了三条核心指令（注：Haswell 初代芯片曾因硬件勘误于 2014 年被 Intel 禁用 TSX，随后在 Broadwell 架构中修复）：

- **`xbegin`**：开启硬件事务，并接收一个“回退地址（Fallback Address）”指针以备中止时跳转（如回退到自旋锁路径）；其行为类似于 C 语言的 `setjmp`，一次调用可能“返回多次”——首次进入事务返回成功码，一旦事务中止则回滚至 `xbegin` 处并返回非成功的状态码；
- **`xend`**：尝试原子提交事务；若失败则自动回滚至 `xbegin`；
- **`xabort`**：由软件显式主动中止当前事务。

**硬件实现与“尽力而为（Best-Effort）”约束**：

- Intel TSX 利用核心私有 **L1 缓存**追踪事务的读集合与写集合；
- 处理器保证已提交事务的内存操作具备严格原子性，但**不保证事务一定能够取得前向进展（Does Not Guarantee Progress）**；
- 处理器可能因多种微架构原因自动中止事务——例如读集合或写集合中的任意缓存行因容量不足或组相联冲突被逐出（Eviction）、发生时钟中断、上下文切换或执行系统调用等；
- Intel 优化指南（第 12 章）专门给出了提高事务提交成功率的调优准则。

### 6.2 TSX 回退路径与锁订阅模式（Slides 57–59）

由于 TSX 不保证前向进展，每个硬件事务都**必须配套一个基于锁的回退路径（Fallback Path）**。关键在于：**回退锁路径必须与硬件事务路径形成互斥重叠，确保当有线程持有回退锁时，任何并发硬件事务都无法提交**。

```cpp
Result status = _xbegin();
if (status == SUCCESS) {
    if (_stop_the_world) {
        _xabort();
    }
    ...
    _xend();
}
else {
    /* Fall back path */
    lock();
    _stop_the_world = true;
    ...
    _stop_the_world = false;
    unlock();
}
```

**代码核心机理剖析**：

1. **开启事务**：`_xbegin()` 进入快速路径并返回 `SUCCESS`；若后续因冲突、容量溢出或显式调用 `_xabort()` 而中止，控制流回滚并令 `_xbegin()` 返回 `!SUCCESS`，转入 `else` 分支。
2. **标志位订阅（Read-Set Subscription）**：快速路径在进入后立即读取 `if (_stop_the_world)`。这一读操作具有双重作用：
   - 若此刻已有线程处于回退路径（`_stop_the_world == true`），事务立即显式调用 `_xabort()` 退出；
   - 更重要的是，该读操作将 `_stop_the_world` 所在缓存行**纳入了本事务的硬件读集合（Read Set）**！
3. **跨路径强制隔离**：假设线程 0 已通过检查正在事务中执行，而此时线程 1 中止并进入 `else` 回退路径、执行 `lock()` 并将 `_stop_the_world = true`——这一写操作会向总线/目录发出独占写请求，立即触发线程 0 的 L1 缓存一致性冲突检测，**强制中止线程 0 的硬件事务**，从而彻底杜绝事务路径与非事务锁路径同时操作共享数据。
4. **提交尝试**：`_xend()` 尝试原子提交；若期间无冲突则返回继续执行，否则回滚至 `_xbegin()`。

### 6.3 TSX 性能实证特征（Slide 60）

根据 CMU 15-418 2016 春季课程项目（Mario Dehesa-Azuara 与 Nick Stanley）的实测结论：

- **受限的追踪容量**：TSX 仅能追踪有限数量的内存位置（受限于 L1 缓存容量与相联度），编程时应**最小化事务内触碰的内存范围**；
- **数据结构选型影响**：例如在事务环境下，**树堆（Treap）的性能优于 AVL 树**，因为 AVL 树严格的旋转自平衡操作会修改更多路径节点，显著扩大事务追踪集合并引发频繁的容量中止；
- **固定启动/提交开销**：单个硬件事务本身的固定开销大约相当于**对同一缓存行执行 6 次原子原语操作**的代价，因此过短的临界区未必值得使用事务，而过长的临界区又容易超出容量上限。

---

## 7. 总结与延伸阅读（Slides 61–62）

### 7.1 核心要点回顾

- **`atomic` 构造**：声明式的原子行为抽象；核心动机是在不（显著）牺牲性能的前提下大幅降低并行同步的编程难度。
- **事务内存实现**：存在纯软件（SW）、纯硬件（HW）及软硬混合（SW+HW）多种方案，核心设计差异体现在三个维度：
  1. 版本管理策略（Eager vs. Lazy）；
  2. 冲突检测策略（Pessimistic vs. Optimistic）；
  3. 冲突检测粒度（Object / Word / Cache-Line）。
- **硬件事务内存（HTM）**：将版本化数据保存在私有缓存中，并将冲突检测直接构建于多核缓存一致性协议之上。

### 7.2 延伸阅读

- R. M. Yoo, C. J. Hughes, K. Lai, and R. Rajwar, *"Performance evaluation of Intel® Transactional Synchronization Extensions for high-performance computing,"* SC '13: Proceedings of the International Conference on High Performance Computing, Networking, Storage and Analysis, Denver, CO, USA, 2013, pp. 1–11, doi: `10.1145/2503210.2503232`.

---

## 8. 附录案例：Java HashMap 的并发演进对比（Slides 63–67）

本节附录以 Java `HashMap`（键到值的哈希表，每个桶采用链表解决冲突）为例，完整对比无同步、粗粒度同步、细粒度锁与事务内存四种并发方案。

### 8.1 非线程安全版本（Slide 63）

```java
public Object get(Object key) {
    int idx = hash(key);         // compute hash
    HashEntry e = buckets[idx];  // find bucket
    while (e != null) {          // find element in bucket
        if (equals(key, e.key))
            return e.value;
        e = e.next;
    }
    return null;
}
```

- **缺点**：在需要并发同步的场景下非线程安全；
- **优点**：在单线程或无需同步时零锁开销。

### 8.2 Java 1.4 粗粒度同步包装层（Slide 64）

```java
public Object get(Object key) {
    synchronized (myHashMap) {   // guards all accesses to hashMap
        return myHashMap.get(key);
    }
}
```

- **优点**：线程安全，实现极其简单；
- **缺点**：全局单锁严重限制并发度，多核可扩展性差。

### 8.3 细粒度锁方案回顾（Slides 65–66）

一种改进思路是缩小锁粒度（例如**每个哈希桶配一把锁 / Lock per Bucket**）：

```java
public Object get(Object key) {
    int idx = hash(key);         // compute hash
    HashEntry e = buckets[idx];  // find bucket
    while (e != null) {          // find element in bucket
        if (equals(key, e.key))
            return e.value;
        e = e.next;
    }
    return null;
}
```

- **效果**：实现线程安全；在平衡树（Balanced Tree）与哈希表（Hash-Table）的 1–16 核基准测试（Slide 66）中，通过降低争用显著缩短了执行时间；
- **代价**：即便在不存在真实并发争用时，每次访问仍需支付显式加锁/解锁的同步开销，且实现扩容（Rehashing）等跨桶操作时复杂度陡增。

### 8.4 事务化 HashMap（Slide 67）

只需将全部操作包裹于 `atomic` 块内即可：

```java
public Object get(Object key) {
    atomic {
        // System guarantees atomicity
        return m.get(key);
    }
}
```

- **优点**：线程安全，编码复杂度与粗粒度锁完全一致；
- **性能与扩展性**：取决于具体的工作负载争用特征（读写比例、键分布）以及底层 `atomic` 的事务内存实现机制（HTM / STM 策略选择）。
