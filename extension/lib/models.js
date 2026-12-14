import { MODEL_CATALOG } from './model-catalog.js';

export { MODEL_CATALOG };
export const PROVIDERS = {
  qwen:{name:'通义千问',catalog:'Qwen',url:'https://dashscope.aliyuncs.com/compatible-mode/v1'},
  zhipu:{name:'智谱',catalog:'Zhipu',url:'https://open.bigmodel.cn/api/paas/v4'},
  doubao:{name:'豆包',catalog:'Doubao',url:'https://ark.cn-beijing.volces.com/api/v3'},
  moonshot:{name:'Moonshot / Kimi',catalog:'Moonshot',url:'https://api.moonshot.cn/v1'},
  deepseek:{name:'DeepSeek',catalog:'DeepSeek',url:'https://api.deepseek.com'},
  minimax:{name:'MiniMax',catalog:'MiniMax',url:'https://api.minimaxi.com/v1'},
  openai:{name:'OpenAI',catalog:'OpenAI',url:'https://api.openai.com/v1'},
  gemini:{name:'Gemini',catalog:'Gemini',url:'https://generativelanguage.googleapis.com/v1beta/openai'},
  xiaomi:{name:'小米 MiMo',catalog:'Xiaomi',url:'https://api.xiaomimimo.com/v1'},
  spark:{name:'讯飞星火',catalog:'Spark',url:'https://spark-api-open.xf-yun.com/v1'},
  ollama:{name:'Ollama',url:'http://127.0.0.1:11434',model:''},
  lmstudio:{name:'LM Studio',url:'http://127.0.0.1:1234/v1',model:''},
  custom:{name:'其他 OpenAI 兼容接口',url:'',model:''},
  relay:{name:'中转接口',url:'',model:''},
};
export const modelsFor = provider => MODEL_CATALOG.providers[PROVIDERS[provider]?.catalog] || [];
export const modelInfo = config => modelsFor(config.provider).find(model=>model.modelId===config.model);
export const imageCapable = model => !model || (model.isMultimodal===true && model.supportsBase64Image===true);
export const requiresKey = provider => !['ollama','lmstudio','custom'].includes(provider);
const applications={qwen:'https://bailian.console.aliyun.com/',zhipu:'https://bigmodel.cn/',doubao:'https://console.volcengine.com/',moonshot:'https://platform.moonshot.cn/',deepseek:'https://platform.deepseek.com/sign_in',minimax:'https://www.minimaxi.com/',openai:'https://platform.openai.com/api-keys',gemini:'https://aistudio.google.com/apikey',xiaomi:'https://platform.xiaomimimo.com/',spark:'https://console.xfyun.cn/'};
for(const [id,url] of Object.entries(applications))PROVIDERS[id].applyUrl=url;
export function modelScope(c) {
  if(['network','local','lan'].includes(c.modelScope))return c.modelScope;
  if(['ollama','lmstudio'].includes(c.provider))return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(c.baseUrl)?'local':'lan';
  return 'network';
}
for (const [id,provider] of Object.entries(PROVIDERS)) if(provider.catalog) provider.model=modelsFor(id)[0]?.modelId || '';

export function resolveModelConfig(config) {
  const model=modelInfo(config),provider=PROVIDERS[config.provider];
  let baseUrl=config.baseUrl;
  if(model?.httpBaseUrl && (baseUrl===provider?.url || modelsFor(config.provider).some(m=>m.httpBaseUrl===baseUrl))) baseUrl=model.httpBaseUrl;
  return {...config,model:model?.apiModelId || config.model,baseUrl};
}
export function ocrConfig(config) {
  return {...config,provider:config.ocrProvider ?? 'qwen',baseUrl:config.ocrBaseUrl ?? PROVIDERS.qwen.url,
    model:config.ocrModel ?? PROVIDERS.qwen.model,apiKey:config.ocrApiKey || '',hasKey:config.hasOcrKey || false,modelScope:config.ocrModelScope};
}
