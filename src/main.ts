import 'dotenv/config';
import { initTelemetry } from './tracing/otel';
initTelemetry();

import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { join } from 'path';
import { AppModule } from './app.module';
import { AllExceptionsFilter } from './common/filters/http-exception.filter';
import { StructuredLoggingInterceptor } from './common/interceptors/logging.interceptor';

async function bootstrap() {
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    rawBody: true, // Preserves req.rawBody for payment webhook HMAC verification
  });

  app.useStaticAssets(join(process.cwd(), 'public'));
  app.enableCors();
  app.enableShutdownHooks();

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: false,
    }),
  );

  app.useGlobalFilters(new AllExceptionsFilter());
  app.useGlobalInterceptors(new StructuredLoggingInterceptor());

  const swaggerConfig = new DocumentBuilder()
    .setTitle('Tomato Live API')
    .setDescription(
      'Real-time food delivery order dispatch, rider location ingestion, live tracking, payments, and AI support.',
    )
    .setVersion('1.0.0')
    .addBearerAuth()
    .build();

  const document = SwaggerModule.createDocument(app, swaggerConfig);
  SwaggerModule.setup('docs', app, document);

  const port = process.env.PORT || 3000;
  await app.listen(port);
  console.log(`Tomato Live API listening on http://localhost:${port}`);
  console.log(`OpenAPI docs available at http://localhost:${port}/docs`);
}

bootstrap();
