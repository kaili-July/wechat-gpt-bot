# HarmonyGPT MVP

一个面向 HarmonyOS 的 GPT 聊天 MVP：ArkTS/ArkUI 手机客户端通过自建 Node.js 后端调用 OpenAI Responses API。

## 目录

- `server/`：后端代理、限流、SSE 流式转发
- `harmony/HarmonyGPT/`：可由 DevEco Studio 打开的 HarmonyOS 工程
- `WECHAT_DEPLOY.md`：微信测试号部署与填写说明

如果目标是在微信中聊天，不需要安装鸿蒙客户端。直接部署 `server/`，然后按照 `WECHAT_DEPLOY.md` 配置微信测试号即可。

## 1. 启动后端

需要 Node.js 20 或更高版本。

```bash
cd server
cp .env.example .env
# 编辑 .env，填入 OPENAI_API_KEY
npm start
```

检查服务：

```bash
curl http://localhost:8787/health
```

测试聊天：

```bash
curl -N http://localhost:8787/api/chat \
  -H 'Content-Type: application/json' \
  -d '{"messages":[{"role":"user","content":"你好"}]}'
```

## 2. 运行鸿蒙客户端

1. 用 DevEco Studio 打开 `harmony/HarmonyGPT`。
2. 等待工程同步，选择手机模拟器或真机。
3. 修改 `entry/src/main/ets/config/AppConfig.ets` 中的 `API_BASE_URL`：
   - 模拟器通常不能用 `localhost` 访问电脑，请填写电脑的局域网 IP，例如 `http://192.168.1.10:8787`。
   - 真机与电脑需在同一局域网；生产环境必须使用 HTTPS。
4. 构建并运行 `entry`。

## 安全说明

- 不要把 `OPENAI_API_KEY` 放进 ArkTS、安装包或 Git 仓库。
- 示例后端包含基础 IP 限流，但正式上线还需用户登录、持久化限额、HTTPS、审计与隐私政策。
- `.env` 已被 Git 忽略。

## 配置

后端环境变量见 `server/.env.example`。默认模型由 `OPENAI_MODEL` 控制；不需要重新发布客户端即可切换。

## 测试

```bash
cd server
npm test
```
