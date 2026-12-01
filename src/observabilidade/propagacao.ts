import type { HttpService } from '@nestjs/axios';
import { HEADER_CORRELACAO_ID, HEADER_REQUEST_ID, requestIdAtual } from './contexto';

export function propagarRequestId(http: HttpService): void {
  http.axiosRef.interceptors.request.use((config) => {
    const requestId = requestIdAtual();
    if (!requestId) return config;
    config.headers.set(HEADER_REQUEST_ID, requestId);
    config.headers.set(HEADER_CORRELACAO_ID, requestId);
    return config;
  });
}
