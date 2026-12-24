/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
export const $commons_S3GetCacheResponse = {
    properties: {
        annotations: {
            type: 'commons_CacheAnnotationsMap',
            description: `Annotations is a map of annotations that can be passed as additional
            context to the cache service. This is not stored in the cache but is published
            in events for tracking purposes.`,
        },
        cache_key: {
            type: 'string',
        },
        cache_version: {
            type: 'string',
        },
        chunks: {
            type: 'array',
            contains: {
                type: 'commons_S3CacheChunk',
            },
        },
        pre_signed_url: {
            type: 'string',
        },
    },
} as const;
