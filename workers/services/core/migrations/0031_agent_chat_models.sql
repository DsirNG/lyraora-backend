-- AI 对话可选模型列表（按模型分别配置第一供应商与第二供应商，供前端模型选择）
ALTER TABLE feature_model_config ADD COLUMN selectable_models_json TEXT;
