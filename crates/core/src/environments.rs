//! The owner may bind exactly one private machine per assistant. Child
//! assignments inherit the submitting tree's scope, never another binding.
use crate::*;
use rusqlite::OptionalExtension;

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Environment {
    pub id: String,
    pub assistant_id: String,
    pub template: String,
    pub accelerator: String,
    pub cpus: u32,
    pub memory_mib: u32,
    pub disk_gib: u32,
}

pub(crate) fn binding(db: &Connection, owner: &str) -> Result<Option<String>> {
    Ok(db
        .query_row(
            "SELECT id FROM pond_environments WHERE assistant_id=?1",
            [owner],
            |r| r.get(0),
        )
        .optional()?)
}

impl Store {
    pub fn environment_busy(&self, environment: &str) -> Result<bool> {
        Ok(self
            .connect()?
            .prepare("SELECT 1 FROM unfinished WHERE environment_id=?1")?
            .exists([environment])?)
    }
    pub fn environments(&self) -> Result<Vec<Environment>> {
        db::list(
            &self.connect()?,
            "SELECT * FROM pond_environments ORDER BY rowid",
            [],
            |r| {
                Ok(Environment {
                    id: r.get("id")?,
                    assistant_id: r.get("assistant_id")?,
                    template: r.get("template")?,
                    accelerator: r.get("accelerator")?,
                    cpus: r.get("cpus")?,
                    memory_mib: r.get("memory_mib")?,
                    disk_gib: r.get("disk_gib")?,
                })
            },
        )
    }

    pub fn bind_environment(&self, config: &Environment) -> Result<()> {
        self.write(|db| {
            db::assistant(db, &config.assistant_id)?;
            assistants::idle(db, &config.assistant_id)?;
            require(binding(db,&config.assistant_id)?.is_none(),"该助手已有专属环境。")?;
            require(Uuid::parse_str(&config.id).is_ok_and(|id|!id.is_nil() && id.to_string()==config.id),"环境标识无效。")?;
            db.execute("INSERT INTO pond_environments(id,assistant_id,template,accelerator,cpus,memory_mib,disk_gib)
                VALUES(?1,?2,?3,?4,?5,?6,?7)",(&config.id,&config.assistant_id,&config.template,&config.accelerator,config.cpus,config.memory_mib,config.disk_gib))?;
            Ok(())
        })
    }

    pub fn configure_environment(
        &self,
        id: &str,
        accelerator: &str,
        cpus: u32,
        memory_mib: u32,
    ) -> Result<()> {
        self.write(|db| {
            require(
                db.execute(
                    "UPDATE pond_environments SET accelerator=?2,cpus=?3,memory_mib=?4
                     WHERE id=?1 AND NOT EXISTS (SELECT 1 FROM unfinished WHERE environment_id=?1)",
                    (id, accelerator, cpus, memory_mib),
                )? == 1,
                "请先确认环境存在并结束所有环境任务。",
            )
        })
    }

    pub fn unbind_environment(&self, environment: &str, owner: &str) -> Result<()> {
        self.write(|db| {
            assistants::idle(db, owner)?;
            require(
                !db.prepare("SELECT 1 FROM unfinished WHERE environment_id=?1")?
                    .exists([environment])?,
                "请先取消或完成环境内的全部任务。",
            )?;
            require(
                db.execute(
                    "DELETE FROM pond_environments WHERE id=?1 AND assistant_id=?2",
                    (environment, owner),
                )? == 1,
                "环境身份不一致，操作已停止。",
            )
        })
    }
}
