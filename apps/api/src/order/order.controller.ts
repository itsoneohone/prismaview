import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { AccessKey } from '@/generated/prisma/client';
import { GetAccessKeyFromReq } from 'src/access-key/decorators';
import { AccessKeyOwnerGuard } from 'src/access-key/guards';
import { GetUserFromJwt } from 'src/auth/decorators';
import { PaginateDto } from 'src/shared/dto';
import { CreateOrderDto, SyncOrdersDto, UpdateOrderDto } from 'src/order/dto';
import { OrderService } from 'src/order/order.service';
import { toSyncEndDate } from 'src/order/common/utils';
import { SerializedUser } from '@user/types';

@Controller('order')
export class OrderController {
  constructor(private orderService: OrderService) {}

  // ------------------------
  // Public routes
  // ------------------------

  @Post()
  createOrder(
    @GetUserFromJwt() user: SerializedUser,
    @Body() dto: CreateOrderDto,
  ) {
    return this.orderService.createOrder(user.id, dto);
  }

  @Patch(':id')
  updateOrderById(
    @GetUserFromJwt('id') userId: number,
    @Param('id') id: number,
    @Body() dto: UpdateOrderDto,
  ) {
    return this.orderService.updateOrderById(userId, id, dto);
  }

  @HttpCode(HttpStatus.NO_CONTENT)
  @Delete(':id')
  deleteOrderById(
    @GetUserFromJwt('id') userId: number,
    @Param('id') id: number,
  ) {
    return this.orderService.deleteOrderById(userId, id);
  }

  @Get()
  getOrders(
    @GetUserFromJwt('id') userId: number,
    @Query() paginate: PaginateDto,
  ) {
    return this.orderService.getOrders(userId, paginate);
  }

  @Post('sync')
  @UseGuards(AccessKeyOwnerGuard)
  syncOrders(
    @GetUserFromJwt('id') userId: number,
    @GetAccessKeyFromReq() accessKey: AccessKey,
    @Body() dto: SyncOrdersDto,
  ) {
    return this.orderService.syncOrders(
      userId,
      accessKey,
      dto.syncMode,
      dto.startDate ? new Date(dto.startDate) : undefined,
      dto.endDate ? toSyncEndDate(dto.endDate) : undefined,
    );
  }
}
