/** 配置类的模型错误（没填、地址或密钥不对、被拒绝）：重试没有用，要带用户去接模型。
 *  限流、超时这类临时问题不算，仍然走普通的失败提示。按后端返回的中文原文判断。 */
const MODEL_SETUP_MARKS = ["模型未配置", "地址无效", "密钥", "拒绝访问", "认证方式", "API Key"];

export function modelSetupIssue(message?: string | null) {
  return Boolean(message && MODEL_SETUP_MARKS.some((mark) => message.includes(mark)));
}
