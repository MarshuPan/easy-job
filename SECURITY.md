# Easy Job 安全说明

## 私下报告漏洞

请使用 GitHub 的 [Report a vulnerability](https://github.com/MarshuPan/easy-job/security/advisories/new) 发送私密报告。也可以登录 GitHub，在本仓库的 **Security → Advisories** 中选择 **Report a vulnerability**。

建议说明受影响的扩展版本、浏览器版本、触发条件、预期行为、实际影响，以及仅用虚构数据即可复现的最少步骤。请在你有权限的环境中验证。无需提供真实账号、生产凭据或原始数据。

如果暂时无法使用私密报告入口，可以在公开 Issue 中只说明「私密报告入口不可用」。请勿在公开 Issue、讨论、PR 或提交记录中披露漏洞细节或敏感材料。

## 发现敏感信息泄露时

1. 若暴露的是密钥或令牌，立即在相应服务撤销并重新生成。若涉及登录 Cookie，请在对应平台使相关会话失效。
2. 停止继续分享相关材料，检查已公开的文件、附件、构建产物和历史提交。删除最新文件不能让旧凭据恢复安全。
3. 通过私密报告告知维护者受影响的版本和位置。只提供定位所需的信息，避免在报告中再次复制敏感原文。

## 一般问题与贡献

- 普通使用问题、功能建议可通过[公开模板](https://github.com/MarshuPan/easy-job/issues/new/choose)提交。
- 请使用虚构的岗位、简历、招聘者和统计数据。请勿上传 API Key、Cookie、私人模型地址、配置导出、聊天内容、诊断分卷、真实截图或带账号标识的 URL。
- 提交前请检查暂存文件和图片。请勿把 `.output/`、`data/runtime/` 或浏览器存储加入仓库。详见[隐私说明](PRIVACY.md)。

安全修复以[最新正式版本](https://github.com/MarshuPan/easy-job/releases/latest)为准。[升级说明](README.md#安装与升级)包含刷新岗位页和聊天页的步骤。
