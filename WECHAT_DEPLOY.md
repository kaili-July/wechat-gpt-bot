# 微信测试号部署

## 微信测试号最终填写内容

- URL：部署完成后使用 `https://<Render分配的域名>/wechat`
- Token：请在部署时自行生成一段随机字符串，并在微信页面与 Render 环境变量中填写同一个值

## Render 环境变量

在 Render 服务的 Environment 页面填写：

- `OPENAI_API_KEY`：你的 OpenAI API Key
- `OPENAI_MODEL`：`gpt-5.6-terra`
- `WECHAT_TOKEN`：你自行生成的随机字符串（必须与微信页面填写的一致）
- `WECHAT_APP_ID`：微信测试号页面中的 appID
- `WECHAT_APP_SECRET`：重置之后的新 appsecret

不要把这些密钥提交到 Git 仓库。`appsecret` 已经在截图中暴露，必须先重置。

## 运行方式

用户给测试公众号发送文字后，服务器立即向微信确认收到，再异步调用 OpenAI，最后通过微信公众号客服消息接口发回结果。发送 `/clear` 可以清空当前用户在内存中的对话记录。

免费实例重启后，内存会话记录会清空，这是测试版的预期行为。
