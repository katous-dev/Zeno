use sqlx::postgres::PgPoolOptions;
use uuid::Uuid;
use zeno_media::metadata::{MetadataLookup, PgRedisMetadataRepo};
use zeno_media::worker::claim_next_job;

#[tokio::test]
async fn workspace_gateway_and_claim() -> Result<(), Box<dyn std::error::Error>> {
    let Ok(dsn) = std::env::var("TEST_DATABASE_URL") else {
        return Ok(());
    };
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(&dsn)
        .await?;
    let schema = format!("media_test_{}", Uuid::new_v4().simple());
    sqlx::raw_sql(&format!(
        "CREATE SCHEMA {schema}; SET search_path={schema}; SET zeno.fingerprint='test'"
    ))
    .execute(&pool)
    .await?;
    let result=async {
        sqlx::raw_sql(include_str!("../../api/db/migrations/00001_base.sql")).execute(&pool).await?;
        sqlx::raw_sql("
        INSERT INTO storage_pools(id,budget_bytes,code) VALUES(gen_random_uuid(),1000,'s3');
        INSERT INTO plans(id,code,name,max_storage_bytes,max_file_size_bytes,max_buckets,max_access_keys,allow_video_hls,max_video_transcode_bytes,max_video_duration_sec) VALUES(gen_random_uuid(),'pro','Pro',1000,900,2,2,true,500,1800);
        INSERT INTO workspaces(id,is_personal,plan_id,pool_id,storage_prefix,rustfs_iam_user) SELECT gen_random_uuid(),false,p.id,s.id,'uabcdef00-','fixture' FROM plans p,storage_pools s;
        INSERT INTO buckets(id,workspace_id,quota_bytes,display_name,rustfs_bucket_name,state) SELECT gen_random_uuid(),id,800,'abc','uabcdef00-abc','active' FROM workspaces;
        INSERT INTO media_assets(id,workspace_id,bucket_id,object_key,kind,source_size_bytes,derived_bucket,derived_prefix,upload_complete,hls_status) SELECT gen_random_uuid(),workspace_id,id,'video','video',30,'derived','a/',true,'pending' FROM buckets;
        INSERT INTO media_jobs(id,workspace_id,bucket_id,asset_id,job_type) SELECT gen_random_uuid(),workspace_id,bucket_id,id,'video_hls' FROM media_assets;
        UPDATE workspaces SET status='suspended';").execute(&pool).await?;
        let repo=PgRedisMetadataRepo::new(pool.clone(),None);
        assert!(repo.get_bucket_meta("uabcdef00-abc").await?.unwrap().user_suspended);
        assert!(claim_next_job(&pool,"worker").await?.is_none());
        sqlx::query("UPDATE workspaces SET status='active'").execute(&pool).await?;
        let job=claim_next_job(&pool,"worker").await?.unwrap();
        assert_eq!(job.attempts,1);
        assert!(claim_next_job(&pool,"other").await?.is_none());
        assert!(repo.get_asset_video_meta(&job.asset_id.to_string()).await?.is_some());
        Ok::<(),Box<dyn std::error::Error>>(())
    }.await;
    sqlx::raw_sql(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&pool)
        .await?;
    result
}
