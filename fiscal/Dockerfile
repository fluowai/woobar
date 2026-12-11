FROM composer:2 AS vendor
# O composer valida as extensões exigidas em composer.json (curl/dom/mbstring/
# openssl/soap/xml/zip) já no `composer install`; a imagem composer:2 não traz
# ext-soap. Instalar as extensões aqui (mesmo instalador do estágio final).
COPY --from=mlocati/php-extension-installer /usr/bin/install-php-extensions /usr/bin/
RUN install-php-extensions curl dom mbstring openssl soap xml zip
WORKDIR /app
COPY composer.json ./
RUN composer install --no-dev --no-interaction --optimize-autoloader --no-scripts
COPY public ./public
COPY src ./src
COPY tools ./tools
RUN composer dump-autoload --optimize --no-dev

FROM php:8.3-cli-bookworm
COPY --from=mlocati/php-extension-installer /usr/bin/install-php-extensions /usr/bin/
RUN install-php-extensions curl dom gd mbstring soap xml zip sockets opcache

WORKDIR /app
COPY --from=vendor /app/vendor ./vendor
COPY --from=vendor /app/public ./public
COPY --from=vendor /app/src ./src
COPY --from=vendor /app/tools ./tools

ENV FISCAL_STORAGE=/app/storage
RUN mkdir -p /app/storage && chown -R www-data:www-data /app/storage

EXPOSE 8080
ENV PHP_CLI_SERVER_WORKERS=4
CMD ["php", "-S", "0.0.0.0:8080", "-t", "public"]
