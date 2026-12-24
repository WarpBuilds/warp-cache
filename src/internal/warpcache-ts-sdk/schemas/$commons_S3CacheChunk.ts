/* generated using openapi-typescript-codegen -- do not edit */
/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */
export const $commons_S3CacheChunk = {
    properties: {
        direct_url: {
            type: 'string',
            description: `DirectURL reads the same chunk straight from the bucket, for a client to switch to when URL
            is slow. Absent when URL already does.`,
        },
        size: {
            type: 'number',
        },
        url: {
            type: 'string',
        },
    },
} as const;
