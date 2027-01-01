import { Body, Controller, Delete, Headers, HttpCode, Post, Query } from '@nestjs/common';
import { StorixClient } from '../storix-client/storix-client.service.js';
import { parseDemoUser } from './demo-user.js';
import { firstQueryValue } from './http-query.js';
import { resolveInternalPath } from './path-guard.js';
import { requireStringFields } from './request-body.js';

@Controller('demo-api/entries')
export class EntriesController {
  constructor(private readonly storixClient: StorixClient) {}

  // move/copy/remove 전부 본문 없는 성공 응답이므로 204로 통일한다. Nest
  // 기본값(POST 201/DELETE 200)을 그대로 두면 프론트엔드 request()가 빈
  // 바디를 response.json()으로 파싱하려다 SyntaxError를 던진다.
  @Post('move')
  @HttpCode(204)
  async move(
    @Headers('x-demo-user') demoUserHeader: string | undefined,
    @Body() body: unknown,
  ): Promise<void> {
    const user = parseDemoUser(demoUserHeader);
    const fields = requireStringFields(body, ['source', 'destination']);
    const source = resolveInternalPath(user, fields.source);
    const destination = resolveInternalPath(user, fields.destination);
    await this.storixClient.move(source, destination);
  }

  @Post('copy')
  @HttpCode(204)
  async copy(
    @Headers('x-demo-user') demoUserHeader: string | undefined,
    @Body() body: unknown,
  ): Promise<void> {
    const user = parseDemoUser(demoUserHeader);
    const fields = requireStringFields(body, ['source', 'destination']);
    const rustScope = this.storixClient.rustMode ? 'file' : undefined;
    const source = resolveInternalPath(user, fields.source, rustScope);
    const destination = resolveInternalPath(user, fields.destination, rustScope);
    await this.storixClient.copy(source, destination);
  }

  @Delete()
  @HttpCode(204)
  async remove(
    @Headers('x-demo-user') demoUserHeader: string | undefined,
    @Query('path') path: string | string[] | undefined,
    @Query('recursive') recursive: string | string[] | undefined,
  ): Promise<void> {
    const user = parseDemoUser(demoUserHeader);
    const rustScope = this.storixClient.rustMode ? 'file' : undefined;
    const internalPath = resolveInternalPath(user, firstQueryValue(path) ?? '', rustScope);
    await this.storixClient.remove(internalPath, firstQueryValue(recursive) === 'true');
  }
}
