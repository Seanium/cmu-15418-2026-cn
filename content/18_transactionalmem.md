本讲（CMU 15-418 / 15-618 Fall 2026 Lecture 18）系统讲授**事务内存**（Transactional Memory, TM）的编程抽象、核心语义、并发优势、实现设计空间以及基于缓存一致性协议的硬件事务内存（HTM）与 Intel TSX 实践。下文严格按照原课程幻灯片（共 67 页）逐页呈现原始讲义图示与完整中文译注。

---

## 1. 课程导言与同步抽象层次的演进（Slides 01–03）

### Slide 01 · 第 18 讲：事务内存

![Slide 01：第 18 讲 事务内存](/assets/slides/18_transactionalmem/slide-01.jpg)

**第 18 讲：事务内存**（Lecture 18: Transactional Memory）

- **课程名称**：并行计算机体系结构与编程（Parallel Computer Architecture and Programming）
- **课程编号与学期**：CMU 15-418 / 15-618，2026 年秋季学期（Fall 2026）
- **致谢标注**：本讲中的许多幻灯片借鉴自 Christos Kozyrakis 教授（原斯坦福大学，现就职于瑞士洛桑联邦理工学院 EPFL）。

---

### Slide 02 · 提升同步的抽象层次

![Slide 02：提升同步的抽象层次](/assets/slides/18_transactionalmem/slide-02.jpg)

- **先前主题：机器级原子操作**（Machine-level atomic operations）
  - 包括取并运算（Fetch-and-Op）、测试并置位（Test-and-Set）、比较并交换（Compare-and-Swap, CAS）、加载链接-条件存储（Load-Linked / Store-Conditional, LL/SC）。
- **随后，我们利用这些原子操作在软件中构建了更高层次的同步原语**：
  - 锁（Locks）、屏障（Barriers）。
  - 我们已经看到，直接使用这些原语编写正确的并行程序非常具有挑战性（极易引入破坏原子性、引发死锁等缺陷）。
- **本讲主题：进一步提升同步的抽象层次**
  - 核心思想：**事务内存**（Transactional Memory）。

---

### Slide 03 · 本讲学习目标

![Slide 03：本讲学习目标](/assets/slides/18_transactionalmem/slide-03.jpg)

学完本讲后，你应当掌握以下内容：

- 什么是**事务**（Transaction）。
- `atomic` 代码块与 `lock` / `unlock` 原语在**语义**（Semantics）上的本质区别。
- 事务内存实现的基本**设计空间**（Design Space）：
  - **数据版本管理策略**（Data versioning policy）
  - **冲突检测策略**（Conflict detection policy）
  - **冲突检测粒度**（Granularity of detection）
- **硬件事务内存**（Hardware Transactional Memory, HTM）实现的基本原理（请思考它与课程前面讨论过的**缓存一致性协议**实现之间有何内在联系）。

---

## 2. 事务内存的编程抽象与核心语义（Slides 04–09）

### Slide 04 · 回顾：通过锁保证原子性

![Slide 04：回顾 通过锁保证原子性](/assets/slides/18_transactionalmem/slide-04.jpg)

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

- `deposit`（存款）是一个**读-改-写**（Read-Modify-Write）操作：我们希望 `deposit` 相对于作用在同一账户上的其他银行操作而言是**原子的**（Atomic）。
- **锁**（Locks）是一种用于同步线程的机制，它通过确保对该账户的**互斥访问**（Mutual Exclusion）来保证更新操作的原子性。

---

### Slide 05 · 使用事务编程

![Slide 05：使用事务编程](/assets/slides/18_transactionalmem/slide-05.jpg)

图示对比了将显式加锁改写为 `atomic` 代码块的过程（左侧使用 `lock` / `unlock`，右侧以红色箭头转换后直接使用 `atomic { ... }`）：

```cpp
// 使用显式锁的版本
void deposit(Acct account, int amount)
{
    lock(account.lock);
    int tmp = bank.get(account);
    tmp += amount;
    bank.put(account, tmp);
    unlock(account.lock);
}

// 改写为使用事务（atomic 代码块）的版本
void deposit(Acct account, int amount)
{
    atomic {
        int tmp = bank.get(account);
        tmp += amount;
        bank.put(account, tmp);
    }
}
```

- **`atomic` 结构是声明式的**（Declarative）：
  - 程序员只需说明**做什么**（what to do，即维持这段代码的原子性），而不需要指定**如何做**（how to do it）。
  - 无需显式地使用或管理锁。
- **底层系统按需实现同步以确保原子性**：
  - 系统**可以**（could）用一把锁来实现 `atomic { }`。
  - 但本讲重点讨论的实现采用**乐观并发**（Optimistic Concurrency）：仅在发生真实争用（读-写冲突 R-W 或写-写冲突 W-W）的情况下才进行串行化。

---

### Slide 06 · 声明式抽象与命令式抽象对比

![Slide 06：声明式抽象与命令式抽象对比](/assets/slides/18_transactionalmem/slide-06.jpg)

- **声明式**（Declarative）：程序员定义**应当做什么**（*what* should be done）
  - 并行任务示例：“执行这 1000 个相互独立的任务。”
  - 同步控制示例（图中红字强调）：“**以原子方式执行这一组操作**。”
- **命令式**（Imperative）：程序员指明**应当如何去做**（*how* it should be done）
  - 并行任务示例：“派生 $N$ 个工作线程，通过从共享任务队列中取出任务来向线程分配工作。”
  - 同步控制示例（图中红字强调）：“**获取一把锁，执行这些操作，然后释放该锁**。”

---

### Slide 07 · 事务内存的核心语义

![Slide 07：事务内存的核心语义](/assets/slides/18_transactionalmem/slide-07.jpg)

- **内存事务**（Memory transaction）
  - 一段**原子且隔离的内存访问序列**（An atomic and isolated sequence of memory accesses）。
  - 灵感源自**数据库事务**（Database transactions）。
- **原子性**（Atomicity，全有或全无 / all or nothing）
  - 当事务**提交**（Commit）时，事务中的所有内存写入一次性同时生效。
  - 当事务**中止**（Abort）时，没有任何写入看起来生效（就好像该事务从未发生过一样）。
- **隔离性**（Isolation）
  - 在事务提交之前，其他任何处理器都无法观测到该事务的写入结果。
- **可串行化**（Serializability）
  - 所有事务看起来像是按照某一个单一的串行顺序依次提交的。
  - 但事务的语义本身并**不保证**具体的提交先后顺序。

---

### Slide 08 · 从单地址一致性到多地址事务语义

![Slide 08：从单地址一致性到多地址事务语义](/assets/slides/18_transactionalmem/slide-08.jpg)

- 换言之，在一致性内存系统（Coherent Memory System）中，我们以往为**单个内存地址**所维护的诸多属性，如今希望将其推广并维护到事务中的**一组读操作和写操作集合**上。

图示在左侧灰框中展示了一个内存事务的读写集合，右侧红色箭头与红字标注其核心语义：

```text
Transaction:
    Reads:  X, Y, Z
    Writes: A, X
```

- **红字标注**：这些内存事务操作要么**全部**被其他处理器观测到，要么**一个都不会**被观测到（它们在效果上仿佛是在同一时刻瞬间发生的）。

---

### Slide 09 · 加载链接与条件存储（LL/SC）

![Slide 09：加载链接与条件存储 LL/SC](/assets/slides/18_transactionalmem/slide-09.jpg)

- **LL/SC 是事务内存的轻量级版本**（a lite version of transactional memory）。
- 它是一对相互配对的指令（而非像比较并交换 Compare-and-Swap 那样的单条原子指令）：
  - `load_linked(x)`：从地址 `x` 加载值。
  - `store_conditional(x, value)`：如果自对应的 `LL` 指令执行以来，地址 `x` 未曾被写入过，则将 `value` 存入 `x`。
- 对应的 ARM 架构指令为：`LDREX` 和 `STREX`。
- **思考题**：如何在支持缓存一致性的处理器上实现 LL/SC？

---

## 3. 事务内存的动机：并发性、故障原子性与可组合性（Slides 10–30）

### Slide 10 · 章节过渡：为什么要引入事务内存

![Slide 10：章节过渡 事务内存的动机](/assets/slides/18_transactionalmem/slide-10.jpg)

本节主题：**引入事务内存的动机**（Motivating transactional memory），从细粒度并发性能、故障原子性、软件可组合性以及语义辨析四个方面展开。

---

### Slide 11 · 双线程并发更新树结构示例

![Slide 11：双线程并发更新树结构示例](/assets/slides/18_transactionalmem/slide-11.jpg)

- **目标**：以线程安全的方式修改树中的**节点 3** 和**节点 4**（由两个线程分别负责修改）。
- **图示说明**：一棵三层树结构，根节点为 `1`，根节点下方连接四个子节点（其中第三个子节点标注为 `2`），每个第二层节点下方各有两个叶子节点；节点 `2` 的两个叶子子节点分别标注为 `3` 和 `4`。
- **幻灯片致谢**：Austen McDonald。

---

### Slide 12 · 细粒度锁示例：手递手加锁（第 1 步）

![Slide 12：手递手加锁 第 1 步锁定节点 1](/assets/slides/18_transactionalmem/slide-12.jpg)

- **目标**：以线程安全的方式修改节点 3 和节点 4。
- **机制**：**手递手加锁**（Hand-over-hand locking，又称锁耦合 Lock Coupling）。
- **图示状态**：线程从树根出发遍历至节点 3，首先获取**节点 1** 的锁（图中节点 `1` 的边框高亮为红色）。
- **幻灯片致谢**：Austen McDonald。

---

### Slide 13 · 细粒度锁示例：手递手加锁（第 2 步）

![Slide 13：手递手加锁 第 2 步锁定节点 2](/assets/slides/18_transactionalmem/slide-13.jpg)

- **目标**：以线程安全的方式修改节点 3 和节点 4。
- **机制**：手递手加锁（Hand-over-hand locking）。
- **图示状态**：在继续持有节点 1 的锁的同时，线程向下遍历并获取**节点 2** 的锁（图中节点 `1` 和节点 `2` 的边框均高亮为红色）。
- **幻灯片致谢**：Austen McDonald。

---

### Slide 14 · 细粒度锁示例：手递手加锁（第 3 步）

![Slide 14：手递手加锁 第 3 步释放节点 1](/assets/slides/18_transactionalmem/slide-14.jpg)

- **目标**：以线程安全的方式修改节点 3 和节点 4。
- **机制**：手递手加锁（Hand-over-hand locking）。
- **图示状态**：成功锁住节点 2 后，释放**节点 1** 的锁，此时仅持有**节点 2** 的锁（图中仅节点 `2` 的边框为红色）。
- **幻灯片致谢**：Austen McDonald。

---

### Slide 15 · 细粒度锁示例：手递手加锁（第 4 步）

![Slide 15：手递手加锁 第 4 步锁定节点 3](/assets/slides/18_transactionalmem/slide-15.jpg)

- **目标**：以线程安全的方式修改节点 3 和节点 4。
- **机制**：手递手加锁（Hand-over-hand locking）。
- **图示状态**：在持有节点 2 的锁的同时，向下获取目标叶子**节点 3** 的锁（图中节点 `2` 和节点 `3` 的边框均高亮为红色）。
- **幻灯片致谢**：Austen McDonald。

---

### Slide 16 · 细粒度锁示例：手递手加锁（第 5 步）

![Slide 16：手递手加锁 第 5 步释放节点 2](/assets/slides/18_transactionalmem/slide-16.jpg)

- **目标**：以线程安全的方式修改节点 3 和节点 4。
- **机制**：手递手加锁（Hand-over-hand locking）。
- **图示状态**：锁定节点 3 后释放节点 2 的锁，此时仅持有**节点 3** 的锁并对其进行修改（图中仅节点 `3` 的边框为红色）。
- **幻灯片致谢**：Austen McDonald。

---

### Slide 17 · 细粒度锁示例：锁会抑制并发性

![Slide 17：细粒度锁会抑制并发性](/assets/slides/18_transactionalmem/slide-17.jpg)

- **目标**：以线程安全的方式修改节点 3 和节点 4。
- **机制**：手递手加锁（Hand-over-hand locking）。
- **图示说明**：两条路径箭头从节点 1 出发，共同经过节点 2，其中红色箭头通往节点 3，橙黄色箭头通往节点 4。
- **核心结论**：**加锁可能会抑制并发性**（Locking can prevent concurrency）——在此例中，修改节点 3 的线程在遍历途中对**节点 1 和节点 2** 加上的锁，会阻塞并延迟另一个线程对**节点 4** 的更新，尽管两个线程最终修改的是彼此独立的叶子节点。
- **幻灯片致谢**：Austen McDonald。

---

### Slide 18 · 事务示例（第 1 步）：事务 A 的读集合

![Slide 18：事务示例 事务 A 读取节点 1、2、3](/assets/slides/18_transactionalmem/slide-18.jpg)

- **图注**：图示高亮显示了作为事务一部分而被访问（触及）的数据节点。
- **图示状态**：节点 `1`、`2`、`3` 的外框高亮为橙黄色，表明**事务 A**（Transaction A）沿路径读取了这三个节点：
  - `READ: 1, 2, 3`
- **幻灯片致谢**：Austen McDonald。

---

### Slide 19 · 事务示例（第 2 步）：事务 A 的写集合

![Slide 19：事务示例 事务 A 写入节点 3](/assets/slides/18_transactionalmem/slide-19.jpg)

- **图注**：图示高亮显示了作为事务一部分而被访问的数据节点。
- **图示状态**：节点 `1`、`2`、`3` 保持橙黄色边框（属于事务 A 的读集合），同时节点 `3` 内部叠加上红色修改标记，表明事务 A 写入了节点 3：
  - **事务 A**（Transaction A）：
    - `READ: 1, 2, 3`
    - `WRITE: 3`
- **幻灯片致谢**：Austen McDonald。

---

### Slide 20 · 事务示例（第 3 步）：事务 A 与事务 B 无冲突并发执行

![Slide 20：事务示例 事务 A 与事务 B 无冲突并发执行](/assets/slides/18_transactionalmem/slide-20.jpg)

- **图注**：图示高亮显示了作为事务一部分而被访问的数据节点。
- **图示状态**：
  - **事务 A**（橙黄色）：`READ: 1, 2, 3`，`WRITE: 3`（节点 3 标有橙黄边框与红色写标记）。
  - **事务 B**（蓝色）：`READ: 1, 2, 4`，`WRITE: 4`（节点 4 标有蓝色边框与红色写标记）。
  - 公共路径上的节点 `1` 和节点 `2` 显示为**橙黄与蓝色交替虚线边框**，表示它们同时位于两个事务的读集合中，但没有任何一方修改它们。
- **结论**：**不存在读-写冲突或写-写冲突！**（NO READ-WRITE or WRITE-WRITE conflicts! 没有任何一个事务写入了另一个事务正在访问的数据。）因此，事务 A 与事务 B 可以完全并发地执行并提交，无需在节点 1 和节点 2 上互斥阻塞。
- **幻灯片致谢**：Austen McDonald。

---

### Slide 21 · 事务示例 #2：写冲突与事务串行化

![Slide 21：事务示例 #2 写冲突与串行化](/assets/slides/18_transactionalmem/slide-21.jpg)

- **场景设定**：两个事务同时修改**节点 3**（Both transactions modify node 3）。
- **图示状态**：节点 `1`、`2`、`3` 均显示为橙黄与蓝色交替边框，且节点 `3` 内部带有红色写标记：
  - **事务 A**（橙黄色）：`READ: 1, 2, 3`，`WRITE: 3`
  - **事务 B**（蓝色）：`READ: 1, 2, 3`，`WRITE: 3`
- **结论**：**存在冲突：两个事务必须串行化执行**（Conflicts exist: transactions must be serialized），因为两个事务都对节点 3 执行了写操作（同时产生读-写与写-写冲突）。
- **幻灯片致谢**：Austen McDonald。

---

### Slide 22 · 性能对比：粗粒度锁、细粒度锁与硬件事务内存（TCC）

![Slide 22：性能对比 粗粒度锁 细粒度锁与 TCC](/assets/slides/18_transactionalmem/slide-22.jpg)

本页展示了两组基准测试曲线，横轴为**处理器数量**（Processors：1、2、4、8、16），纵轴为**执行时间**（Execution Time，越低越好），对比三种实现方案：**粗粒度锁**（coarse locks，深蓝线）、**细粒度锁**（fine locks，品红线）以及 **TCC**（橙黄线；图中标注“TCC 是一种在硬件中实现的事务内存系统”）：

1. **上图：HashMap（哈希表）**（纵轴范围 $0.0000 \sim 1.0000$）
   - **粗粒度锁**：从 1 核时的 $1.00$ 仅略微下降至 4 核的约 $0.87$，随后在 8 核和 16 核反而反弹至约 $0.90 \sim 0.93$，几乎没有可扩展性。
   - **细粒度锁**与 **TCC**：两条曲线几乎重合，均随核心数增加近线性下降——从 1 核的 $1.00$ 降至 2 核约 $0.52$、4 核约 $0.29$、8 核约 $0.15$、16 核约 $0.08$。
2. **下图：Balanced Tree（平衡树）**（纵轴范围 $0.0000 \sim 4.0000$）
   - **粗粒度锁**：从 1 核时的 $1.00$ 缓慢恶化至 16 核时的约 $1.35$。
   - **细粒度锁**：在 1 核时执行时间高达 **$4.00$**（因每次树遍历都要频繁获取和释放大量节点锁，带来极高的单线程同步开销），随核数增加虽有所下降（2 核约 $2.3$、4 核约 $1.25$、8 核约 $0.72$、16 核约 $0.60$），但直到 8 核以上才刚刚超过粗粒度锁。
   - **TCC**：在 1 核时执行时间低于 $1.00$（约 $0.87$），且一路平滑扩展至 16 核的约 $0.15$，在整个核心数区间内显著优于粗粒度锁与细粒度锁。

---

### Slide 23 · 故障原子性：基于锁的异常处理困境

![Slide 23：故障原子性 基于锁的异常处理困境](/assets/slides/18_transactionalmem/slide-23.jpg)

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

- **手动捕获异常的复杂性**：
  - 程序员必须针对每种异常情况逐一编写“撤销（undo）”代码。
  - 复杂度极高：必须精确追踪已经修改了哪些状态、应当撤销什么以及如何撤销。
  - 部分中间副作用可能会暴露给其他线程可见。
  - 例如：若存在某个未被捕获的异常分支导致未能正确清理或释放资源，甚至可能让整个系统陷入死锁。

---

### Slide 24 · 故障原子性：基于事务的自动回滚

![Slide 24：故障原子性 基于事务的自动回滚](/assets/slides/18_transactionalmem/slide-24.jpg)

```java
void transfer(A, B, amount)
{
    atomic {
        withdraw(A, amount);
        deposit(B, amount);
    }
}
```

- **如今由底层系统负责处理异常**：
  - 涵盖所有异常（程序员显式捕获并处理的异常除外）。
  - 一旦发生未处理异常，事务会自动**中止**（Abort），并且所有内存更新都会被自动**撤销**（Undone）。
  - 回顾核心语义：一个事务要么完整提交，要么完全不提交——绝不会有部分更新对其他线程可见。
  - 例如：绝不会出现某个崩溃失败的线程仍然占着锁不放的问题。

---

### Slide 25 · 可组合性：基于锁的代码难以组合与死锁风险

![Slide 25：可组合性 基于锁的代码与死锁](/assets/slides/18_transactionalmem/slide-25.jpg)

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

并发调用场景（图中红色大字标出 **DEADLOCK!**）：

```java
// Thread 0:
transfer(x, y, 100);

// Thread 1:
transfer(y, x, 100);
```

- **组合基于锁的代码非常棘手**：
  - 需要全局统一的约定策略（例如全系统统一的加锁顺序）才能确保正确性。
  - 全局策略会破坏软件的**模块化**（Modularity）。
- **程序员陷入“多加一把锁”与“极难实现”的两难境地** \*（原文双关梗：*caught between an extra lock and a hard (to implement) place*，化用英文俚语 *between a rock and a hard place*）：
  - **粗粒度锁**：性能低下。
  - **细粒度锁**：性能较好，但极易引发死锁。
- **页脚注释**：\* Kayvon 的妙语，太精彩了舍不得删。（Kayvon's line. Too good to remove.）

---

### Slide 26 · 可组合性：事务的优雅嵌套与组合

![Slide 26：可组合性 事务的优雅组合](/assets/slides/18_transactionalmem/slide-26.jpg)

```java
void transfer(A, B, amount) {
    atomic {
        withdraw(A, amount);
        deposit(B, amount);
    }
}
```

并发调用场景：

```java
// Thread 0:
transfer(x, y, 100);

// Thread 1:
transfer(y, x, 100);
```

- **事务能够优雅地组合（在理论上）**：
  - 程序员只需声明全局意图（保证 `transfer` 操作的原子执行）。
  - 无需了解底层模块内部的全局同步实现策略。
  - `transfer` 中的事务会自动包含（subsume）`withdraw` 和 `deposit` 内部定义的任何事务。
  - **最外层事务**（Outermost transaction）定义了最终的原子性边界。
- **系统同时管理并发执行与必要的串行化**：
  - 对于 `transfer(A, B, 100)` 与 `transfer(B, A, 200)`：存在数据冲突，系统自动将其**串行化**（而不会发生死锁）。
  - 对于 `transfer(A, B, 100)` 与 `transfer(C, D, 200)`：操作互不相交的账户，系统自动让它们**并发执行**。

---

### Slide 27 · 事务内存的优势与愿景

![Slide 27：事务内存的优势与愿景](/assets/slides/18_transactionalmem/slide-27.jpg)

- **易于使用的同步构造**
  - 程序员很难手工把同步写对。
  - 程序员只需声明原子性需求，由底层系统高质量地加以实现。
  - 主张：事务像粗粒度锁一样容易使用。
- **通常能达到与细粒度锁媲美的性能**
  - 自动提供读-读并发（Read-Read Concurrency）与细粒度并发。
  - **性能可移植性**（Performance portability）：针对 4 核 CPU 设计的加锁方案，在 64 核 CPU 上可能不再是最佳方案。
  - **生产力论点**：系统对事务的支持可以用 **10% 的开发时间**，换取专家手写细粒度锁 **90% 的性能收益**。
- **故障原子性与恢复能力**
  - 线程发生故障时不存在“丢失锁”的问题。
  - 故障恢复机制极其简洁：故障恢复 = 事务中止 + 重启（`transaction abort + restart`）。
- **可组合性**（Composability）
  - 支持软件模块之间安全且可扩展的组合。

---

### Slide 28 · 关键语义辨析：atomic 代码块不等于 lock 与 unlock

![Slide 28：atomic 代码块不等于 lock 加 unlock](/assets/slides/18_transactionalmem/slide-28.jpg)

右侧红字醒目提示：**务必透彻理解这一语义差异！**（Make sure you understand this difference in semantics!）

- **本质区别**（$\text{Atomic \{ \}} \neq \text{lock()} + \text{unlock()}$）
  - **`atomic`**：高层级的**原子性声明**（High-level declaration of atomicity）
    - 不指定实现原子性的具体方式。
  - **`lock`**：底层的**阻塞原语**（Low-level blocking primitive）
    - 锁本身并不自动提供原子性或隔离性（需要程序员遵循访问协议才能间接达成）。
- **牢记以下要点**
  - 锁确实可以用于实现 `atomic` 代码块，但是……
  - 锁的用途并不局限于实现原子性（例如可用于线程间同步等待、顺序控制等）：
    - 因此**不能**将程序中所有使用锁的地方都机械地替换为 `atomic` 区域。
  - `atomic` 能消除许多数据竞争（Data Races），但使用 `atomic` 代码块编程仍然可能出现**原子性违背**（Atomicity Violations）：例如，程序员错误地将一段本**应当**保持原子的操作序列拆成了两个独立的 `atomic` 代码块。

---

### Slide 29 · 思考题：能否将条件等待中的 synchronized 替换为 atomic

![Slide 29：思考题 能否将 synchronized 替换为 atomic](/assets/slides/18_transactionalmem/slide-29.jpg)

如果把下面代码中的 `synchronized` 替换为 `atomic`，会发生什么？

```java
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

- **解析提示**：在原代码中，`lock1` 和 `lock2` 是两把不同的锁，Thread 1 写入 `flagA = true` 后立即对其他线程可见，Thread 2 写入 `flagB = true` 后也立即对 Thread 1 可见，两个线程可以彼此“握手”并顺利退出 `while` 循环。但如果将两者替换为 `atomic` 代码块，由于事务具有**隔离性**（Isolation），在事务提交前 `flagA = true` 与 `flagB = true` 均对对方不可见，两个线程都会永远卡在各自的 `while` 循环中无法抵达提交点，从而彻底死锁（无法满足可串行化语义）。

---

### Slide 30 · 程序员误用导致的原子性违背

![Slide 30：程序员误用导致的原子性违背](/assets/slides/18_transactionalmem/slide-30.jpg)

```cpp
// Thread 1                          |  // Thread 2
atomic                               |  atomic
{                                    |  {
    ...                              |      ...
    ptr = A;                         |      ptr = NULL;
    ...                              |  }
}                                    |
                                     |
atomic                               |
{                                    |
    B = ptr->field;                  |
}                                    |
```

- **程序员失误**：线程 1 中一段在逻辑上本应是原子的代码序列，被错误地拆分成了两个独立的 `atomic` 代码块；这使得线程 2 得以在两个 `atomic` 块之间的间隙将指针 `ptr` 置为 `NULL`，从而导致线程 1 在第二个 `atomic` 块中解引用空指针崩溃。

---

## 4. 事务内存的实现设计空间（Slides 31–45）

### Slide 31 · 章节过渡：实现事务内存

![Slide 31：章节过渡 实现事务内存](/assets/slides/18_transactionalmem/slide-31.jpg)

本节主题：**实现事务内存**（Implementing transactional memory），系统剖析数据版本管理、冲突检测时机、检测粒度以及主流软硬件系统落地方案。

---

### Slide 32 · 回顾事务语义（ACID 与 TM）

![Slide 32：回顾事务语义](/assets/slides/18_transactionalmem/slide-32.jpg)

- **原子性**（Atomicity，全有或全无 / all or nothing）
  - 提交时，所有内存写入一次性同时生效。
  - 若发生中止，所有写入均不生效。
- **隔离性**（Isolation）
  - 在提交之前，任何其他代码都无法观测到当前事务的写入。
- **可串行化 / 一致性**（Serializability / Consistency）
  - 所有事务看起来按照单一的串行顺序提交。
  - 但具体的提交次序本身并不受保证。
- **持久性**（Durability）
  - 修改持久保存。
  - **对于事务内存（TM）而言并不严格成立**（主存易失，TM 重点保证 ACI 语义）。

---

### Slide 33 · 事务内存实现基础与路线选择

![Slide 33：事务内存实现基础与路线选择](/assets/slides/18_transactionalmem/slide-33.jpg)

- **TM 系统必须同时提供原子性与隔离性**
  - 且不能以牺牲并发度为代价。
- **基本实现需求**
  - **数据版本管理**（Data versioning）：使事务**能够中止**（ALLOWS transaction to abort）。
  - **冲突检测与消解**（Conflict detection and resolution）：决定**何时中止**（WHEN to abort）。
- **实现路线选项**
  - **硬件事务内存**（Hardware transactional memory, HTM）
  - **软件事务内存**（Software transactional memory, STM）
  - **混合事务内存**（Hybrid transactional memory）
    - 例如：硬件加速的软件事务内存（hardware-accelerated STMs）。

---

### Slide 34 · 数据版本管理概述

![Slide 34：数据版本管理概述](/assets/slides/18_transactionalmem/slide-34.jpg)

**数据版本管理**（Data versioning）的核心职责是：为并发执行的事务同时管理**未提交**（新）与**已提交**（旧）两种数据版本。主要有两种策略：

1. **急切版本管理**（Eager versioning，基于撤销日志 undo-log based）
2. **惰性版本管理**（Lazy versioning，基于写缓冲区 write-buffer based）

---

### Slide 35 · 急切版本管理（基于撤销日志）

![Slide 35：急切版本管理 基于撤销日志](/assets/slides/18_transactionalmem/slide-35.jpg)

**核心策略**：立即就地更新内存，同时维护一份“**撤销日志**”（Undo log）以备事务中止时回滚。

图示通过四个象限展示了执行事务的线程（Thread）、撤销日志（Undo log）与内存（Memory）的状态演变：

1. **开始事务**（Begin Transaction）：内存中存有 `X: 10`，撤销日志为空。
2. **执行写操作 `Write x ← 15`**：线程**直接将新值写入内存**（内存更新为 `X: 15`），同时**将旧值记入撤销日志**（撤销日志记录 `X: 10`）。
3. **提交事务**（Commit Transaction）：新值 `X: 15` 已经在内存中就位，只需直接丢弃/清空撤销日志（图中撤销日志被打上红叉）。
4. **中止事务**（Abort Transaction）：必须读取撤销日志中的旧值 `X: 10` 写回内存，将内存恢复为 `X: 10`，然后清空撤销日志（图中红色箭头从撤销日志指向内存，随后日志被打叉清除）。

---

### Slide 36 · 惰性版本管理（基于写缓冲区）

![Slide 36：惰性版本管理 基于写缓冲区](/assets/slides/18_transactionalmem/slide-36.jpg)

**核心策略**：将内存更新暂存到事务私有的**写缓冲区**（Write buffer）中，仅在事务提交时才将缓冲区刷写回内存。

图示通过四个象限展示了状态演变：

1. **开始事务**（Begin Transaction）：内存中存有 `X: 10`，写缓冲区为空。
2. **执行写操作 `Write x ← 15`**：内存保持原值 `X: 10` 不动，线程将新值写入事务私有的写缓冲区（写缓冲区记录 `X: 15`）。
3. **提交事务**（Commit Transaction）：将写缓冲区中的 `X: 15` 刷写至实际内存（内存变为 `X: 15`），并清空写缓冲区（图中红色箭头从写缓冲区指向内存，随后写缓冲区被打叉清除）。
4. **中止事务**（Abort Transaction）：内存仍保持干净的旧值 `X: 10`，只需直接丢弃/清空写缓冲区即可（图中仅写缓冲区被打上红叉，无需回写内存）。

---

### Slide 37 · 急切版本管理与惰性版本管理的权衡对比

![Slide 37：数据版本管理权衡对比](/assets/slides/18_transactionalmem/slide-37.jpg)

- **目标**：为并发事务管理未提交（新）版本与已提交（旧）版本的数据。
- **急切版本管理**（Eager versioning，基于撤销日志）
  - 写操作时直接更新实际内存位置。
  - 在日志中维护撤销信息（每次 store 操作都会引入日志记录开销）。
  - **优点**：**提交更快**（数据早已写入内存）。
  - **缺点**：**中止更慢**，且存在**容错问题**（试想若线程在事务执行中途崩溃，脏数据已留在内存中）。
  - **设计哲学**（右侧红字）：“立即写入内存，寄希望于事务不会中止（实在不得不中止时再处理回滚）。”
- **惰性版本管理**（Lazy versioning，基于写缓冲区）
  - 在提交之前将数据暂存在写缓冲区中。
  - 在事务提交时才更新实际内存位置。
  - **优点**：**中止极快**（只需清空缓冲区/日志），且不存在中途崩溃污染主存的容错问题。
  - **缺点**：**提交更慢**（提交时需将写缓冲区批量刷新到内存）。
  - **设计哲学**（右侧红字）：“不到非写不可的时刻，绝不写入实际内存。”

---

### Slide 38 · 冲突检测基础：冲突类型与读写集追踪

![Slide 38：冲突检测基础](/assets/slides/18_transactionalmem/slide-38.jpg)

- **必须检测并处理事务之间的冲突**：
  - **读-写冲突**（Read-write conflict）：事务 A 读取了地址 `X`，而地址 `X` 被另一个尚未提交的待决事务 B 写入（或反之）。
  - **写-写冲突**（Write-write conflict）：事务 A 和事务 B 均处于执行中（未提交状态），且两者都向同一个地址 `X` 执行了写入。
- **系统必须追踪每个事务的读集合与写集合**：
  - **读集合**（Read-set）：事务内部所读取的所有内存地址。
  - **写集合**（Write-set）：事务内部所写入的所有内存地址。

---

### Slide 39 · 悲观冲突检测

![Slide 39：悲观冲突检测](/assets/slides/18_transactionalmem/slide-39.jpg)

- **在每一次加载（load）或存储（store）操作期间实时检测冲突**：
  - 硬件实现（HTM）会借助**缓存一致性动作**（Coherence actions）来检测冲突（后文将详细展开）。
  - **设计哲学**：“我怀疑冲突随时可能发生，因此每次内存操作之后都要检查一下是否已经撞车……如果最终注定要回滚，那还不如现在就发现并处理，以免浪费后续计算工作。”
- **由“争用管理器”**（Contention manager）**在检测到冲突时决定令事务停顿等待（stall）还是中止（abort）**：
  - 可以采用多种优先级策略来快速处理常见情形。

---

### Slide 40 · 悲观冲突检测执行案例分析（Case 1–4）

![Slide 40：悲观冲突检测案例分析](/assets/slides/18_transactionalmem/slide-40.jpg)

右上角备注：**以下示意图假设在写冲突上采用“激进型”争用管理器：写入者胜出**（"aggressive" contention manager on writes: writer wins）。纵轴向下表示时间（Time），蓝色竖条代表事务 `T0`，绿色竖条代表事务 `T1`。

- **Case 1：成功**（Success）
  - `T0` 执行 `rd A`（检查无冲突）→ `T1` 执行 `wr B`（检查无冲突）→ `T0` 执行 `wr C`（检查无冲突）→ 两者读写集合完全不相交，`T1` 与 `T0` 均顺利提交（`commit`）。
- **Case 2：及早检测并停顿**（Early detect and stall）
  - `T0` 先执行 `wr A`（检查通过）；随后 `T1` 执行 `rd A`，检查时立即发现与 `T0` 对 `A` 的写入发生读-写冲突。争用管理器令 `T1` **停顿等待**（`stall`），直至 `T0` 完成并 `commit` 后，`T1` 恢复执行并最终 `commit`。
- **Case 3：中止**（Abort）
  - `T0` 先执行 `rd A`（检查通过）；随后 `T1` 执行 `wr A`，检查发现与 `T0` 冲突。由于“写入者胜出”，`T0` 被迫**中止并重启**（`restart`）。重启后 `T0` 再次尝试 `rd A`，此时触发与 Case 2 相同的冲突而进入 `stall`，直到 `T1` 完成 `commit` 后，`T0` 才恢复执行并 `commit`。
- **Case 4：无前向进展**（No progress）
  - `T0` 执行 `wr A`（通过）→ `T1` 执行 `wr A`，因“写入者胜出”导致 `T0` 被迫 `restart` → 重启后的 `T0` 再次执行 `wr A`，又反过来令 `T1` 被迫 `restart` → 重启后的 `T1` 再次执行 `wr A`，又令 `T0` 再次 `restart`……两者交替互相中止，陷入**活锁**（Livelock）。
  - **思考题**：如何避免活锁？（question: how to avoid livelock? 例如引入指数退避、时间戳优先/老事务优先等争用管理策略。）

---

### Slide 41 · 乐观冲突检测

![Slide 41：乐观冲突检测](/assets/slides/18_transactionalmem/slide-41.jpg)

- **仅在事务尝试提交（commit）时检测冲突**：
  - 硬件实现（HTM）：通过缓存一致性动作验证写集合（validate write set）——为写集合中的缓存行请求**独占访问权**（exclusive access）。
  - **直觉思想**：“让我们往好处想，先放手并发执行，等到事务尝试提交时再一并解决所有冲突。”
- **发生冲突时，优先让正在提交的事务胜出**：
  - 其他与之冲突的未提交事务随后可能需要中止。
  - 若多个正在提交的事务彼此冲突，则由**争用管理器**决定提交优先级。
- **注意：乐观策略与悲观策略可以组合使用**：
  - 不少软件事务内存（STM）系统对**读操作**采用乐观检测，而对**写操作**采用悲观检测。

---

### Slide 42 · 乐观冲突检测执行案例分析（Case 1–4）

![Slide 42：乐观冲突检测案例分析](/assets/slides/18_transactionalmem/slide-42.jpg)

纵轴向下表示时间（Time），执行期间不做逐条指令冲突检查，仅在 `commit` 时刻广播验证（`check`）：

- **Case 1：成功**（Success）
  - `T0` 执行 `rd A`、`wr C`，`T1` 执行 `wr B`。两者依次到达 `commit` 并进行验证，均无冲突，双双成功提交。
- **Case 2：中止**（Abort）
  - `T0` 执行 `wr A`，`T1` 执行 `rd A`。由于执行期间未加拦截，`T1` 读到了旧值；随后 `T0` 到达 `commit` 并广播验证，发现 `T1` 的读集合与 `T0` 的写集合在 `A` 上冲突。正在提交的 `T0` 胜出并成功提交，`T1` 被迫 `restart`，重新执行 `rd A` 后再验证并 `commit`。
- **Case 3：成功**（Success）
  - `T0` 执行 `rd A`，`T1` 执行 `wr A`（但 `T1` 尚未提交，其写入在隔离下对 `T0` 不可见）。`T0` 率先到达 `commit`，此时 `T1` 尚未提交，验证通过，`T0` 成功提交；随后 `T1` 到达 `commit` 并验证，此时 `T0` 已提交完毕不再冲突，`T1` 也顺利提交！等价于串行顺序 `T0 → T1`（对比悲观检测 Case 3 中 `T0` 被迫中止的情形，乐观检测反而避免了不必要的中止）。
- **Case 4：保证前向进展**（Forward Progress）
  - `T0` 和 `T1` 均执行 `rd A` 与 `wr A`。`T1` 率先到达 `commit` 并胜出提交，导致 `T0` 在收到验证信号后 `restart`；重启后的 `T0` 再次执行 `rd A`、`wr A` 并顺利 `commit`。由于**每次中止必然伴随另一个事务的成功提交**，乐观检测天然避免了 Case 4 中的双双活锁，至少保证了系统层面的前向进展。

---

### Slide 43 · 冲突检测策略的权衡对比

![Slide 43：冲突检测策略的权衡对比](/assets/slides/18_transactionalmem/slide-43.jpg)

- **悲观冲突检测**（Pessimistic conflict detection，又称“急切检测 / eager”）
  - **优点**：及早发现冲突（需撤销的无效工作量更少，且能把一部分中止转化为停顿等待）。
  - **缺点**：无法保证前向进展（可能活锁），且在某些场景下会导致更多的中止（如 Case 3）。
  - **缺点**：需要细粒度通信（每次 load / store 都必须执行冲突检查）。
  - **缺点**：冲突检测位于程序执行的关键路径（Critical path）上。
- **乐观冲突检测**（Optimistic conflict detection，又称“惰性检测 / lazy”或“提交时检测 / commit”）
  - **优点**：具备**前向进展保证**（Forward progress guarantees）。
  - **优点**：支持**批量通信与批量冲突检测**（Bulk communication and conflict detection）。
  - **缺点**：发现冲突较晚（可能浪费较多已执行工作），且仍然可能存在**公平性问题**（例如长事务反复被短事务提交打断而饥饿）。

---

### Slide 44 · 冲突检测粒度

![Slide 44：冲突检测粒度](/assets/slides/18_transactionalmem/slide-44.jpg)

- **对象粒度**（Object granularity，常用于基于软件的 STM 技术）
  - **优点**：降低时间和空间元数据开销。
  - **优点**：贴近程序员对数据结构的逻辑推理模型。
  - **缺点**：在大对象（例如数组）上容易产生严重的**伪共享**（False sharing，访问同一数组不同元素却被判为冲突）。
- **机器字粒度**（Machine word granularity）
  - **优点**：最大程度减少伪共享。
  - **缺点**：显著增加元数据的时间与空间开销。
- **缓存行粒度**（Cache-line granularity）
  - **优点**：在对象粒度与机器字粒度之间取得良好折中（且天然契合硬件缓存一致性协议）。
- **混合粒度策略**：可以混搭使用以兼得两者之长——例如对数组采用字粒度，而对其他普通对象采用对象粒度等。

---

### Slide 45 · 事务内存实现设计空间代表系统

![Slide 45：事务内存实现设计空间代表系统](/assets/slides/18_transactionalmem/slide-45.jpg)

- **硬件事务内存系统**（Hardware TM systems）
  - 惰性版本管理 + 乐观冲突检测（Lazy + optimistic）：**Stanford TCC**
  - 惰性版本管理 + 悲观冲突检测（Lazy + pessimistic）：**MIT LTM**、**Intel VTM**
  - 急切版本管理 + 悲观冲突检测（Eager + pessimistic）：**Wisconsin LogTM**
  - 急切版本管理 + 乐观冲突检测（Eager + optimistic）：**不切实际**（not practical，因为急切版本管理直接改写主存，若不在写入前悲观检测隔离，其他事务会直接读到脏数据破坏隔离性）。
- **软件事务内存系统**（Software TM systems）
  - 惰性 + 乐观读/乐观写（Lazy + optimistic rd/wr）：**Sun TL2**
  - 惰性 + 乐观读/悲观写（Lazy + optimistic rd / pessimistic wr）：**Microsoft OSTM**（MS OSTM）
  - 急切 + 乐观读/悲观写（Eager + optimistic rd / pessimistic wr）：**Intel STM**
  - 急切 + 悲观读/悲观写（Eager + pessimistic rd/wr）：**Intel STM**
- **最优设计仍是一个开放研究问题**
  - 硬件（HW）、软件（SW）与混合（Hybrid）方案各自的最优组合可能各不相同。

---

## 5. 硬件事务内存（HTM）微架构与 Intel TSX 实践（Slides 46–62）

### Slide 46 · 硬件事务内存核心思路

![Slide 46：硬件事务内存核心思路](/assets/slides/18_transactionalmem/slide-46.jpg)

- **在处理器缓存（Caches）中实现数据版本管理**：
  - 将写缓冲区（Write buffer）或撤销日志（Undo log）保存在缓存之中。
  - 为缓存行新增元数据位，用于追踪事务的**读集合**与**写集合**。
- **借助缓存一致性协议（Cache coherence protocol）实现冲突检测**：
  - 通过一致性查找请求来检测不同核心上事务之间的冲突。
  - 同时适用于基于**监听**（Snooping）和基于**目录**（Directory）的一致性协议。
- **注意**：
  - 在事务开始时，还必须保存一份**寄存器检查点**（Register checkpoint），以便在事务中止时能够完整恢复执行上下文状态（如程序计数器 PC 与通用寄存器）。

---

### Slide 47 · HTM 缓存行元数据与一致性冲突检测设计

![Slide 47：HTM 缓存行元数据与一致性冲突检测设计](/assets/slides/18_transactionalmem/slide-47.jpg)

- **为缓存行添加标注以追踪读集合与写集合**：
  - **`R` 位**（Read bit）：指示该数据曾被当前事务读取（在执行 load 时置位）。
  - **`W` 位**（Write bit）：指示该数据曾被当前事务写入（在执行 store 时置位）。
    - `R` / `W` 位可以按**字粒度**或**缓存行粒度**设置。
  - 在事务提交或中止时，所有 `R` / `W` 位会被**一次性批量清零**（gang-cleared）。
  - 若采用急切版本管理（Eager versioning），则需要额外的第二次缓存写入来记录撤销日志。

图示展示了一条按**字粒度**追踪读写集的扩展缓存行结构：

```text
[ M ] [   Tag   ] [ R ][ W ][ Word 1 ]  ...  [ R ][ W ][ Word N ]
  ^                                                       ^
  |                                                       |
该缓存行的 MESI 状态位（例如 M 状态）           本图示按字粒度追踪读集合与写集合
```

- **缓存一致性请求通过检查 `R` / `W` 位来检测冲突**：
  - 观测到针对 `W` 位为 1 的字的**共享读请求**（shared request） $\rightarrow$ **读-写冲突**（read-write conflict）。
  - 观测到针对 `R` 位为 1 的字的**独占写请求**（exclusive / intent to write request） $\rightarrow$ **写-读冲突**（write-read conflict）。
  - 观测到针对 `W` 位为 1 的字的**独占写请求**（exclusive / intent to write request） $\rightarrow$ **写-写冲突**（write-write conflict）。

---

### Slide 48 · 惰性-乐观型 HTM 实现示例：CPU 扩展

![Slide 48：惰性-乐观型 HTM 实现示例 CPU 扩展](/assets/slides/18_transactionalmem/slide-48.jpg)

副标题注明：本示例展示经典的惰性-乐观（Lazy-Optimistic）HTM 教学设计（**并非 Intel TSX 的具体实现**）。

- **CPU 内部改动**（图中 CPU 框内以橙色阴影表示寄存器影子副本，并新增橙色的 `TM State` 模块）：
  - **支持寄存器状态检查点**（Checkpoint register state）：许多现代 CPU 的乱序执行与推测恢复机制本身已具备类似能力。
  - **事务内存状态寄存器**（TM state registers）：保存当前事务状态、指向中止处理程序（Abort handler）的指针等控制信息。
- 图中下方的普通缓存（Cache）尚未改动，仅包含传统的 `V`（有效位）、`Tag`（标签）与 `Data`（数据）列。

---

### Slide 49 · 惰性-乐观型 HTM 实现示例：缓存扩展

![Slide 49：惰性-乐观型 HTM 实现示例 缓存扩展](/assets/slides/18_transactionalmem/slide-49.jpg)

- **缓存改动**（图中在 Cache 的每一行左侧新增两列橙色位 `R` 和 `W`，与 `V`、`Tag`、`Data` 并列）：
  - **`R` 位**：指示该缓存行是否属于当前事务的**读集合**（read set）。
  - **`W` 位**：指示该缓存行是否属于当前事务的**写集合**（write set）。

---

### Slide 50 · HTM 事务执行追踪（第 1 步）：事务开始（Xbegin）

![Slide 50：HTM 事务执行 第 1 步 Xbegin](/assets/slides/18_transactionalmem/slide-50.jpg)

右侧指令序列（黑色箭头指向当前执行的 **`Xbegin`**）：

```text
Xbegin           <-- 当前指令
    Load A
    Load B
    Store C ⇐ 5
Xcommit
```

- **事务开始**（Transaction begin）：
  - 初始化 CPU 的 TM 状态与缓存状态（图中缓存的 `R`、`W` 位均初始化为 `0`、`0`）。
  - 保存当前**寄存器检查点**（Take register checkpoint）。

---

### Slide 51 · HTM 事务执行追踪（第 2 步）：加载 A（Load A）

![Slide 51：HTM 事务执行 第 2 步 Load A](/assets/slides/18_transactionalmem/slide-51.jpg)

右侧黑色箭头指向当前执行的 **`Load A`**。

- **加载操作**（Load operation）：
  - 若发生缓存缺失，则正常向内存/一致性互连发起共享读请求以服务该缺失。
  - 将数据标记为**读集合**的一部分：图中缓存对应条目填入 `V=1`、`Tag=A`，同时将其 **`R` 位置为 `1`**（`W` 位保持 `0`）。

---

### Slide 52 · HTM 事务执行追踪（第 3 步）：加载 B（Load B）

![Slide 52：HTM 事务执行 第 3 步 Load B](/assets/slides/18_transactionalmem/slide-52.jpg)

右侧黑色箭头指向当前执行的 **`Load B`**。

- **加载操作**（Load operation）：
  - 若发生缓存缺失，按需服务该缓存缺失。
  - 将数据标记为**读集合**的一部分：图中缓存另一行填入 `V=1`、`Tag=B`，并将其 **`R` 位置为 `1`**、`W` 位保持 `0`（此时缓存中 `A` 与 `B` 的 `R` 位均为 `1`）。

---

### Slide 53 · HTM 事务执行追踪（第 4 步）：存储 C（Store C ⇐ 5）

![Slide 53：HTM 事务执行 第 4 步 Store C](/assets/slides/18_transactionalmem/slide-53.jpg)

右侧黑色箭头指向当前执行的 **`Store C ⇐ 5`**。

- **存储操作**（Store operation）：
  - 若发生缓存缺失，按需服务该缓存缺失。
  - 将数据标记为**写集合**的一部分：图中缓存新增条目 `V=1`、`Tag=C`，将其 **`W` 位置为 `1`**（`R` 位保持 `0`），并将新值 `5` 仅缓存在本地（惰性版本管理）。
  - **关键思考题**（原文标注）：*注意：此时并不会将该缓存行加载为独占（Exclusive）状态。为什么？*
    - **原因解析**：因为本示例采用的是**惰性版本管理 + 乐观冲突检测**！在执行阶段不发送独占请求（`RdX` / `upgradeX`），就不会提前使其他核心的副本失效或触发其他事务的悲观冲突；真正的独占权获取与写集验证被推迟到提交阶段（`Xcommit`）统一进行。

---

### Slide 54 · HTM 事务执行追踪（第 5 步）：快速两阶段提交（Xcommit）

![Slide 54：HTM 事务执行 第 5 步 Xcommit](/assets/slides/18_transactionalmem/slide-54.jpg)

右侧黑色箭头指向当前执行的 **`Xcommit`**。缓存中 `C` 行右侧伸出橙色向外箭头，标注：
`upgradeX C`（结果：`C` 现已转入独占脏状态 `exclusive-dirty`，即 MESI 的 `M` 状态）。

- **快速两阶段提交**（Fast two-phase commit）：
  1. **验证阶段**（Validate）：按需为写集合中的所有缓存行请求独占访问权（`RdX` / `upgradeX`），此例中向总线/目录发送 `upgradeX C`。
  2. **提交阶段**（Commit）：一旦写集合全部获得独占权，硬件**一次性批量复位所有 `R` 位和 `W` 位**（图中 `B`、`A`、`C` 三行的 `R`、`W` 位全部瞬时归零为 `0, 0`），从而将写集合中的推测数据瞬间转正为普通的有效脏数据（valid dirty data），整个事务原子提交完成。

---

### Slide 55 · HTM 事务执行追踪（第 6 步）：冲突检测与快速中止

![Slide 55：HTM 事务执行 第 6 步 冲突检测与中止](/assets/slides/18_transactionalmem/slide-55.jpg)

**场景假设**：在本地事务执行到 `Store C ⇐ 5`（尚未提交）期间，**远端处理器提交了一个写入 `A` 和 `D` 的事务**（Assume remote processor commits transaction with writes to A and D）。

图示缓存右侧收到两条来自另一核心提交阶段的一致性请求：
- `upgradeX A` $\rightarrow$ 命中本地缓存行 `A`（其 `R=1`），标以**红叉** ❌；
- `upgradeX D` $\rightarrow$ 未命中本地读集合或写集合，标以**对勾** ✓。
- 右侧图注说明：来自另一核心提交操作的一致性请求（远端核心对 `A` 的写入与本地对 `A` 的读取发生冲突，从而触发本地未决事务的中止）。

- **快速冲突检测与中止**（Fast conflict detection and abort）：
  - **检查**（Check）：在本地读集合与写集合中查找收到的独占请求。
  - **中止**（Abort）：将写集合中的缓存行置为无效（invalidate write set，直接丢弃 `C` 的推测更新）、**一次性批量清零 `R` 和 `W` 位**，并将 CPU 状态恢复到事务开始时保存的**寄存器检查点**（restore to register checkpoint）。

---

### Slide 56 · Intel Haswell 架构的硬件事务内存支持（RTM / TSX）

![Slide 56：Intel Haswell 架构的硬件事务内存支持](/assets/slides/18_transactionalmem/slide-56.jpg)

- **面向“受限事务内存”**（Restricted Transactional Memory, RTM）**的指令集**：
  - `xbegin`：接受一个指向“**回退地址**”（fallback address）的指针，用于在事务中止时跳转执行。
    - 例如：回退到使用自旋锁（spin-lock）保护的代码路径。
    - 类似于 C 语言的 `setjmp`，该函数调用可以**返回多次**（首次启动事务时返回一次，若中途回滚则再次从此处返回并携带中止状态码）。
  - `xend`：结束并尝试提交事务。
  - `xabort`：由软件显式触发事务中止。
  - **硬件实现机制**：在 **L1 缓存**中追踪事务的读集合与写集合。
- **处理器保证所有内存操作以原子方式提交**：
  - 但处理器可能因**多种原因**自动中止事务（例如：读集合或写集合中的任意一条缓存行因容量不足或冲突缺失被从 L1 缓存中逐出，都会导致事务中止）。
  - **该硬件实现不保证前向进展**（因此必须提供回退地址 fallback address）。
  - Intel 优化手册（第 12 章）提供了如何降低事务中止概率的编程指南。
- **页脚注释**：\* Haswell 初版芯片出货时带有硬件缺陷，导致 Intel 在 2014 年发现该问题后通过微码禁用了 TSX，并在随后的 Broadwell 架构芯片中完成了修复。

---

### Slide 57 · TSX 不保证前向进展：回退路径与锁协同

![Slide 57：TSX 不保证前向进展](/assets/slides/18_transactionalmem/slide-57.jpg)

- **事务可能因诸多原因失败**（不仅限于数据冲突，还包括缓存容量溢出、中断、系统调用、不支持的指令等）。
- **编写回退路径（Fallback paths）仍然需要使用锁**：
  - 回退路径必须与事务路径存在交集/重叠（注：原文“most overlap”为“must overlap”之笔误，即两条路径必须共享并感知同一同步状态，防止事务路径与锁路径并发破坏原子性）。
  - **加锁路径必须能够阻止并发事务成功提交**（一旦有线程进入回退锁路径，正在运行的事务必须检测到并中止，绝不能在持锁期间浑水摸鱼提交）。

---

### Slide 58 · TSX 编程示例（上）：事务启动与提交控制流

![Slide 58：TSX 编程示例 事务启动与提交](/assets/slides/18_transactionalmem/slide-58.jpg)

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

右侧箭头标注解释了事务路径的起点与终点：

- **指向 `_xbegin()`**：启动一个事务（Start a transaction）
  - 可以返回多次（Can return multiple times）。
  - 当发生中止或冲突时，将返回非 `SUCCESS` 状态（`!SUCCESS`），控制流随之进入 `else` 分支。
- **指向 `_xend()`**：尝试提交事务（Attempt to commit the transaction）
  - 成功提交后正常向下返回；若提交失败则硬件回滚并重新跳回 `_xbegin()` 处返回错误码。

---

### Slide 59 · TSX 编程示例（下）：全局锁回退路径与标志位监测

![Slide 59：TSX 编程示例 回退锁与标志位监测](/assets/slides/18_transactionalmem/slide-59.jpg)

沿用同一份 TSX 代码，右侧三个箭头揭示了**回退锁路径如何与事务路径协同工作**（即“订阅锁”模式）：

- **指向 `if (_stop_the_world) { _xabort(); }`** —— **检查标志位**（Check the flag）：
  - 如果已有其他线程持锁进入回退路径，则主动调用 `_xabort()` 中止；
  - 更巧妙的是，哪怕此刻 `_stop_the_world` 为 `false`，读取该变量也会**自动将 `_stop_the_world` 加入当前事务的读集合**（Adds the flag to the read set）！
- **指向 `lock();`** —— **使用一把锁作为回退路径**（Use a lock as fallback）。
- **指向 `_stop_the_world = true;`** —— **标记锁正在使用中**（Flag that a lock is in use）：
  - 一旦回退线程将 `_stop_the_world` 置为 `true`，由于所有正在并发执行的硬件事务都将该标志位加入了各自的读集合，硬件缓存一致性协议会立即检测到读-写冲突，从而**自动中止所有正在进行中的事务**，确保事务路径与回退锁路径严格互斥。

---

### Slide 60 · TSX 性能特性与数据结构选择

![Slide 60：TSX 性能特性与数据结构选择](/assets/slides/18_transactionalmem/slide-60.jpg)

- **TSX 只能追踪数量有限的内存位置**（受限于 L1 缓存容量与相联度）：
  - 编程时应**尽量减少事务内触及的内存范围**（Minimize memory touched）。
- **例如：树堆（Treap）的表现优于 AVL 树**：
  - AVL 树在插入/删除时频繁触发自平衡旋转与高度更新，会显著扩大事务的读写追踪集合（Self-balancing increases tracked set），从而增大容量中止与冲突中止的概率。
- **事务本身存在固定开销**：
  - 启动并提交一次 TSX 事务的开销，大致相当于对同一缓存行执行 **6 次原子原语操作**的开销。
- **页脚致谢**：上述实测结果由 Mario Dehesa-Azuara 与 Nick Stanley 在 2016 年春季课程项目中收集。

---

### Slide 61 · 本讲总结：事务内存全景回顾

![Slide 61：本讲总结 事务内存全景回顾](/assets/slides/18_transactionalmem/slide-61.jpg)

- **`atomic` 构造：对原子行为的高层声明**
  - 核心动机：大幅简化并发同步编程的复杂度，同时不（显著）牺牲执行性能。
- **事务内存的实现**
  - 学术界与工业界提出了多种变体：软件（SW）、硬件（HW）以及软硬件混合（SW+HW）。
  - 不同实现主要在三个维度上存在差异：
    - **数据版本管理策略**（急切 Eager vs. 惰性 Lazy）
    - **冲突检测策略**（悲观 Pessimistic vs. 乐观 Optimistic）
    - **冲突检测粒度**（对象 / 缓存行 / 机器字）
- **硬件事务内存**（HTM）
  - 多版本数据保存在处理器缓存中。
  - 冲突检测机制直接构建在多核缓存一致性协议之上。

---

### Slide 62 · 延伸阅读文献

![Slide 62：延伸阅读文献](/assets/slides/18_transactionalmem/slide-62.jpg)

- R. M. Yoo, C. J. Hughes, K. Lai and R. Rajwar, *"Performance evaluation of Intel® Transactional Synchronization Extensions for high-performance computing,"* in *SC '13: Proceedings of the International Conference on High Performance Computing, Networking, Storage and Analysis*, Denver, CO, USA, 2013, pp. 1–11, doi: `10.1145/2503210.2503232`.

---

## 6. 补充案例回顾：Java HashMap 的线程安全演进（Slides 63–67）

### Slide 63 · 补充示例：非线程安全的 Java HashMap

![Slide 63：补充示例 Java HashMap](/assets/slides/18_transactionalmem/slide-63.jpg)

- **映射关系**：$\text{Key} \to \text{Value}$
  - 实现方式：采用哈希表结构，每个桶（bucket）维护一条单向链表。

```java
public Object get(Object key) {
    int idx = hash(key);         // compute hash（计算哈希值）
    HashEntry e = buckets[idx];  // find bucket（定位哈希桶）
    while (e != null) {          // find element in bucket（遍历桶内链表查找元素）
        if (equals(key, e.key))
            return e.value;
        e = e.next;
    }
    return null;
}
```

- **缺点**：**非线程安全**（在需要多线程同步的场景下会出错）。
- **优点**：在不需要同步的单线程场景下，**没有任何加锁开销**。

---

### Slide 64 · 粗粒度同步的 Synchronized HashMap

![Slide 64：粗粒度同步的 Synchronized HashMap](/assets/slides/18_transactionalmem/slide-64.jpg)

- **Java 1.4 的解决方案：同步包装层**（synchronized layer）
  - 可将任意 `Map` 包装转换为线程安全版本。
  - 使用由程序员显式指定的**粗粒度锁**（Coarse-grained locking）。

```java
public Object get(Object key) {
    synchronized (myHashMap) {   // guards all accesses to hashMap（保护对整个哈希表的所有访问）
        return myHashMap.get(key);
    }
}
```

- **粗粒度同步 HashMap 的评价**：
  - **优点**：线程安全，且极易编写。
  - **缺点**：严重限制并发性，多核可扩展性差。

---

### Slide 65 · 回顾：面向 HashMap 的细粒度锁同步方案

![Slide 65：回顾 细粒度锁同步方案](/assets/slides/18_transactionalmem/slide-65.jpg)

**问题回顾**（来自先前关于细粒度同步的课程）：有哪些方法可以让 Java 的 `HashMap` 变成线程安全的？

```java
public Object get(Object key) {
    int idx = hash(key);         // compute hash（计算哈希值）
    HashEntry e = buckets[idx];  // find bucket（定位哈希桶）
    while (e != null) {          // find element in bucket（遍历桶内链表查找元素）
        if (equals(key, e.key))
            return e.value;
        e = e.next;
    }
    return null;
}
```

- **一种解决方案**：采用更细粒度的同步（例如为每个哈希桶分别配备一把锁，lock per bucket）。
  - 这样确实实现了线程安全，但即便在无竞争或无需同步的情况下，每次操作依然要付出加锁与解锁的开销。

---

### Slide 66 · 回顾：细粒度锁在哈希表与平衡树上的性能表现

![Slide 66：回顾 细粒度锁的性能表现](/assets/slides/18_transactionalmem/slide-66.jpg)

**核心结论**：通过细粒度加锁降低争用能够带来更好的多核性能（Reducing contention via fine-grained locking leads to better performance）。

本页展示了仅包含**粗粒度锁**（coarse locks，深蓝线）与**细粒度锁**（fine locks，品红线）的对比曲线（横轴为处理器数 1、2、4、8、16，纵轴为执行时间，越低越好）：

1. **上图：Hash-Table（哈希表）**（纵轴 $0.0000 \sim 1.0000$）
   - 粗粒度锁基本停滞在 $0.87 \sim 1.00$ 之间无法扩展；细粒度锁从 1 核的 $1.00$ 顺利降至 16 核的约 $0.09$，获得接近线性的加速比。
2. **下图：Balanced Tree（平衡树）**（纵轴 $0.0000 \sim 5.0000$）
   - 粗粒度锁在 $1.00 \sim 1.35$ 附近停滞并略微恶化；细粒度锁由于单核加锁开销巨大，1 核时执行时间高达约 $4.00$，虽然随着核数增至 8 核和 16 核降至约 $0.72$ 和 $0.60$ 从而反超粗粒度锁，但其高昂的基础同步代价清晰凸显了手工细粒度锁的局限性（与 Slide 22 中加入硬件事务内存 TCC 后的对比形成呼应）。

---

### Slide 67 · 事务型 HashMap（Transactional HashMap）

![Slide 67：事务型 HashMap](/assets/slides/18_transactionalmem/slide-67.jpg)

- **只需将所有操作包裹在 `atomic` 代码块中即可**：
  - `atomic` 代码块的语义：由底层系统确保块内逻辑的原子性。

```java
public Object get(Object key) {
    atomic {                     // System guarantees atomicity（系统保证原子性）
        return m.get(key);
    }
}
```

- **事务型 HashMap 的评价**：
  - **优点**：线程安全，且极其易于编写（与粗粒度同步代码同样简洁）。
  - **那么性能与可扩展性如何？**
    - 取决于具体的工作负载特征以及 `atomic` 的底层实现机制（即本讲前文所系统探讨的数据版本管理、冲突检测与硬件/软件 TM 实现细节）。
