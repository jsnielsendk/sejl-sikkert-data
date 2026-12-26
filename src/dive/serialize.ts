/**
 * Dive tiles round only at write time. Current speed stays 0.01 m/s, direction
 * is a whole degree in [0, 360), water temperature is 0.1 °C, and bottom depth
 * is a whole metre. Direction is oceanographic, toward, like the current tiles.
 * Speed is always m/s, so the unit is omitted. Empty cells stay {}.
 */

import { roundDirectionText } from '../serializeTile';
import type { DiveCell, DiveForecast, DiveLevelSample } from './convert';

function requireFinite(value: number, label: string): number {
  if (!Number.isFinite(value)) {
    throw new Error(`Dive tile ${label} is not finite (${String(value)}).`);
  }
  return value;
}

function trimZeros(text: string): string {
  if (!text.includes('.')) {
    return text === '-0' ? '0' : text;
  }
  const trimmed = text.replace(/0+$/, '').replace(/\.$/, '');
  return trimmed === '-0' ? '0' : trimmed;
}

function emitRounded(value: number, decimals: number, label: string): string {
  return trimZeros(requireFinite(value, label).toFixed(decimals));
}

function emitLevel(sample: DiveLevelSample): string {
  const parts = [
    `"directionDegrees":${roundDirectionText(sample.current.directionDegrees)}`,
    `"speed":${emitRounded(sample.current.speed, 2, 'current speed')}`,
  ];
  if (sample.waterTempC !== undefined) {
    parts.push(`"waterTempC":${emitRounded(sample.waterTempC, 1, 'water temperature')}`);
  }
  if (sample.bottomDepthM !== undefined) {
    parts.push(`"bottomDepthM":${String(Math.round(requireFinite(sample.bottomDepthM, 'bottom depth')))}`);
  }
  return `{${parts.join(',')}}`;
}

function emitCell(cell: DiveCell): string {
  const parts: string[] = [];
  if (cell.surface) {
    parts.push(`"surface":${emitLevel(cell.surface)}`);
  }
  if (cell['5m']) {
    parts.push(`"5m":${emitLevel(cell['5m'])}`);
  }
  if (cell['10m']) {
    parts.push(`"10m":${emitLevel(cell['10m'])}`);
  }
  if (cell.bottom) {
    parts.push(`"bottom":${emitLevel(cell.bottom)}`);
  }
  return `{${parts.join(',')}}`;
}

function emitAxis(values: readonly number[]): string {
  return `[${values.map((value) => emitRounded(value, 4, 'coordinate')).join(',')}]`;
}

export function serializeDiveTile(forecast: DiveForecast): string {
  const head = [
    `"regionId":${JSON.stringify(forecast.regionId)}`,
    `"providerId":${JSON.stringify(forecast.providerId)}`,
    `"model":${JSON.stringify(forecast.model)}`,
    `"modelRunAt":${JSON.stringify(forecast.modelRunAt)}`,
    `"fetchedAt":${JSON.stringify(forecast.fetchedAt)}`,
    `"expiresAt":${JSON.stringify(forecast.expiresAt)}`,
    `"license":${JSON.stringify(forecast.license)}`,
    `"licenseUrl":${JSON.stringify(forecast.licenseUrl)}`,
    `"attribution":${JSON.stringify(forecast.attribution)}`,
    `"timeAxis":${JSON.stringify(forecast.timeAxis)}`,
    `"depthLevels":${JSON.stringify(forecast.depthLevels)}`,
  ];
  const geometry = `"geometry":{"kind":"grid","latitudes":${emitAxis(forecast.geometry.latitudes)},"longitudes":${emitAxis(forecast.geometry.longitudes)},"samples":[${forecast.geometry.samples
    .map((step) => `[${step.map((row) => `[${row.map((cell) => emitCell(cell)).join(',')}]`).join(',')}]`)
    .join(',')}]}`;
  return `{${head.join(',')},${geometry}}`;
}
