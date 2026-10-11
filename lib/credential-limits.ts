export const MAX_MODEL_CREDENTIALS = 40;
export const MAX_MODEL_CREDENTIALS_PER_PERSISTENCE = 20;
// Keys are sent in HTTP headers, so only visible ASCII is valid.
export const API_KEY_PATTERN = /^[\x21-\x7E]+$/;
export const API_KEY_CHARACTER_MESSAGE = 'API Key 含有空格、换行、不可见字符、全角字符或引号，请重新复制原始密钥。';
