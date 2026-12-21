/** HTTP 와 WebSocket 이 함께 쓰는 허용 출처 목록. */
export const CORS_ORIGINS: (string | RegExp)[] = [
  'http://localhost:8080',
  'http://localhost:8081',
  'http://localhost:19006',
  'http://10.177.176.102:8081',
  'https://api.gwangsan.io.kr',
  'https://gwangsan.io.kr',
  /^https?:\/\/.*\.exp\.direct$/,
];
