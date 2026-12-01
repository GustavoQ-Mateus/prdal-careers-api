import type { HttpService } from '@nestjs/axios';
import { HEADER_CORRELACAO_ID, HEADER_REQUEST_ID, requestIdAtual } from './contexto';

export const HEADER_ORIGEM = 'x-prdal-origem';
const ORIGEM_API = 'api';

export function propagarRequestId(http: HttpService): void {
  http.axiosRef.interceptors.request.use((config) => {
    config.headers.set(HEADER_ORIGEM, ORIGEM_API);
    const requestId = requestIdAtual();
    if (!requestId) return config;
    config.headers.set(HEADER_REQUEST_ID, requestId);
    config.headers.set(HEADER_CORRELACAO_ID, requestId);
    return config;
  });
}
