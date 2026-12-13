# Changelog

## 0.3.8

**修：chip 胶囊本身仍显示 `default-workspace`**（#2 的补充报告）。

0.3.7 把菜单行、toast、picker 都收敛到了 `labelOf()`，但 chip 的那个标题走的是另一条路径
（`titleFromDescribe()` → `setTitle()`），那里还是直接读 `spaces[i].title`，漏网了。

- chip 胶囊现在和「移动到」下拉显示同一个本地化名字
- 拖到「未分组」时的 toast 也一并收口（`detachedFrom` 同样可能带存储标题）

**兼容性**：补记 `0.3.0-rc.1: compatible`。在 DSH 0.3.0-rc.1 上实测路由正常
（`/status` 报 `releaseLive` / `moveLive` / `dragMove`，`/describe` 正确列出工作区）。
## 0.3.7

**隐私：测试夹具不再借用真实盘符与真实格式的 UUID。**


把样例里借来的真实标识换掉：

- 测试夹具的 `E:` / `D:` 盘符改成 `X:`，内容与断言同步
- 三个真实格式的 UUID 换成明显合成的值
- `package.json` 的 author 统一为 `DDDMUC`
- 本包仓库的提交作者同步为 `DDDMUC`

**发布内容没有代码变化。**

## 0.3.6

**默认工作区显示存储标题而不是本地化名字**（#2）。

### 问题

界面语言是中文时，chip 和「移动到」列表里默认工作区显示成 `default-workspace`，
而官方侧栏显示「默认工作区」。

DSH 把「存储标题」和「显示名」分成两层：

- `workspace.json` 里那个 `title` 是 Host 首次初始化时写死的，**不随界面语言变化**；
- 官方界面另有一层显示名。`workspaceDisplayTitle(title, localizedDefault)` 只有一句判断：

  ```js
  title === 'default-workspace' ? localizedDefault : title
  ```

插件原先六处直接渲染 `workspace.title`，于是漏掉了这一层。

### 改法

补上同一层映射，并收敛到一处：

```js
labelOf(workspace)
```

判定只认**精确等于** `default-workspace`（和官方一致），所以 `default-workspace-2`
这种用户自己起的名字不会被误本地化。

**为什么在客户端做而不是 Host：** locale 插件的 Host 半只存显式偏好，源码注释写明
`absence delegates to the browser` —— 最终语言由浏览器决定，Host 不知道。
所以 `/describe` 协议不动，改由 client 读 `document.documentElement.lang` /
`navigator.language` 判断语言。

文案逐字取自 `@deepseek-ai/dsh-client-locale` 的 `workspace.defaultName`（zh / en / ja）。
以后 DSH 若给插件暴露 `t()`，应当换掉 `defaultWorkspaceLabel()`。

### 覆盖的六处

| 位置 | 用途 |
|---|---|
| 移动菜单行 | 「移动到」下拉里的工作区名 |
| 移动完成的 toast | `{ws}` 占位符 |
| 目标标题兜底 | `targetTitle` 缺失时的显示名 |
| chip 菜单行 | 输入框上方 chip 的下拉 |
| picker（两处） | 自绘面板的工作区名 |

### 验证

119 条测试全过，其中 3 条是这次的：默认工作区被本地化、`default-workspace-2` 不被误伤、
没有 title 时退回 id。做过反向验证 —— 让 `labelOf` 直接返回存储标题，那条测试立刻失败。
