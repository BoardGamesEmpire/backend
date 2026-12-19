import { DatabaseModule } from '@bge/database';
import { Module } from '@nestjs/common';
import { DefaultHomeLayoutController } from './default-home-layout.controller';
import { DefaultHomeLayoutService } from './default-home-layout.service';
import { UserHomeLayoutController } from './user-home-layout.controller';
import { UserHomeLayoutService } from './user-home-layout.service';

/** Home layouts (#1830): a user's own, and the server's default. */
@Module({
  controllers: [DefaultHomeLayoutController, UserHomeLayoutController],
  imports: [DatabaseModule],
  providers: [DefaultHomeLayoutService, UserHomeLayoutService],
})
export class HomeLayoutModule {}
