import type { EstadoCircuito } from './sinal';

const circuitos = new Map<string, EstadoCircuito>();

export function registrarCircuito(origem: string, destino: string, estado: EstadoCircuito): void {
  circuitos.set(`${origem}->${destino}`, estado);
}

export function circuitosAtuais(): Record<string, EstadoCircuito> {
  return Object.fromEntries(circuitos);
}

export function limparCircuitos(): void {
  circuitos.clear();
}
