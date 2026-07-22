import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { PLUGIN_MESSAGE_ANNOTATION_PORT } from '../../core/plugins/plugin-host-ports';
import { Message } from './entities/message.entity';
import { MessageAnnotation } from './entities/message-annotation.entity';
import { MessageAnnotationService } from './message-annotation.service';

/**
 * The annotation store (fork feature). No controller: it exposes no HTTP read surface. SessionModule imports it so
 * the message projector can announce eligible inbound media; the plugin runtime reaches it through the port alias.
 */
@Module({
  imports: [TypeOrmModule.forFeature([Message, MessageAnnotation], 'data')],
  providers: [
    MessageAnnotationService,
    // An alias, not a factory, so lifecycle hooks are not dispatched twice on the same instance.
    { provide: PLUGIN_MESSAGE_ANNOTATION_PORT, useExisting: MessageAnnotationService },
  ],
  exports: [MessageAnnotationService],
})
export class MessageAnnotationsModule {}
