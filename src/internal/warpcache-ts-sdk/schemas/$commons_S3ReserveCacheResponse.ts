/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
export const $commons_S3ReserveCacheResponse = {
    properties: {
        chunked: {
            type: 'boolean',
        },
        pre_signed_urls: {
            type: 'array',
            contains: {
                type: 'string',
            },
        },
        upload_id: {
            type: 'string',
        },
        upload_key: {
            type: 'string',
        },
    },
} as const;
